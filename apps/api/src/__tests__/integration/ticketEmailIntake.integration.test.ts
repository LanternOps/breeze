/**
 * Incoming ticket mail is stored in Postgres before it is confirmed, and finished
 * once (#15358). Real Postgres, real Redis, the real webhook route, worker function
 * and regular pass; only the Mailgun form is built here and the worker is driven by
 * hand, so a test can lose a job or stop a worker at an exact point.
 */
import './setup';
import { createHmac, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const SIGNING_KEY = 'intake-test-signing-key';
vi.mock('../../config/validate', async (importActual) => ({
  ...(await importActual<typeof import('../../config/validate')>()),
  getConfig: () => ({ MAILGUN_INBOUND_SIGNING_KEY: SIGNING_KEY, TICKETS_INBOUND_DOMAIN: 'tickets.intake.test' }),
}));

// One test makes the message-link write fail the way a lost lock race does. Every
// other call goes through to the real code.
const link = vi.hoisted(() => ({ failWith: null as string | null, lookupFails: false, lookups: 0 }));
vi.mock('../../services/ticketEmailLinks', async (importActual) => {
  const actual = await importActual<typeof import('../../services/ticketEmailLinks')>();
  return {
    ...actual,
    // The first ledger read of the pipeline: fails for as long as a test wants.
    findLinkByMessageId: async (...args: Parameters<typeof actual.findLinkByMessageId>) => {
      link.lookups += 1;
      if (link.lookupFails) throw Object.assign(new Error('forced'), { code: '57014' });
      return actual.findLinkByMessageId(...args);
    },
    claimMessageLink: async (...args: Parameters<typeof actual.claimMessageLink>) => {
      if (link.failWith) {
        const code = link.failWith;
        link.failWith = null;
        if (code === 'pool') throw new DbPoolAcquireTimeoutError({ contextLabel: 'test', elapsedMs: 1, timeoutMs: 1 });
        throw Object.assign(new Error('forced'), { code });
      }
      return actual.claimMessageLink(...args);
    },
  };
});

// The Microsoft 365 file fetch: each entry is the answer to one try.
const graph = vi.hoisted(() => ({ answers: [] as Array<'files' | 'down'>, tries: 0 }));
vi.mock('../../services/ticketMailbox/mailboxToken', () => ({ getMailboxToken: async () => 'token' }));
vi.mock('../../services/ticketMailbox/graphMailClient', async (importActual) => ({
  ...(await importActual<typeof import('../../services/ticketMailbox/graphMailClient')>()),
  listMessageAttachments: async () => {
    graph.tries += 1;
    if (graph.answers.shift() !== 'files') throw Object.assign(new Error('Graph 503'), { status: 503 });
    return [{ '@odata.type': '#microsoft.graph.fileAttachment', id: 'f1', name: 'scan.pdf', contentType: 'application/pdf', size: 12, isInline: false }];
  },
  getFileAttachmentBytes: async () => Buffer.from('%PDF-1.4 abc'),
}));

import { asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db as appPool, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { DbPoolAcquireTimeoutError } from '../../db/prologueDeadline';
import {
  contacts, customerEmailDomains, partnerInboundDomains, partners, portalUsers, ticketComments, ticketEmailInbound, ticketEmailIntake,
  ticketMailboxConnections, ticketMailboxTenantOwnerships, tickets,
} from '../../db/schema';
import { ticketAttachments } from '../../db/schema/ticketAttachments';
import { handleInboundEmail } from '../../jobs/inboundEmailWorker';
import { emailWebhookRoutes } from '../../routes/tickets/emailWebhook';
import {
  acceptInboundEmail, claimIntake, completeIntake, InboundEmailNotStoredError, listSpentIntake, MAX_STORED_TEXT_CHARS, releaseIntake,
} from '../../services/inboundEmail/intake';
import { runInboundIntakePass } from '../../services/inboundEmail/intakeRun';
import { processInboundEmail } from '../../services/inboundEmail/inboundEmailService';
import { normalizeMailgunForm } from '../../services/inboundEmail/mailgun';
import { getInboundEmailQueue, type InboundEmailJobData, type MailboxGenerationContext } from '../../services/inboundEmailQueue';
import { convertEmailInbound, listEmailInboundQueue } from '../../services/ticketConfigService';
import { getTicketEventsQueue } from '../../services/ticketEvents';
import { cascadeDeletePartner } from '../../services/tenantCascade';
import { bindVerifiedTenant, createPendingConnection, disableConnection } from '../../services/ticketMailbox/connectionService';
import type { NormalizedInboundEmail } from '../../services/inboundEmail/types';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const admin = () => getTestDb() as any;

interface Tenant { partnerId: string; orgId: string; domain: string; customer: string }

/** A partner with a mail domain and one customer who has a portal login (the "known sender" path). */
async function tenant(): Promise<Tenant> {
  const s = randomUUID().slice(0, 8);
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const domain = `mail-${s}.intake.test`;
  const customer = `jane-${s}@customer.test`;
  await admin().insert(partnerInboundDomains).values({ partnerId: partner.id, domain, provider: 'mailgun', verificationStatus: 'verified' });
  await admin().insert(portalUsers).values({ browserAccess: 'granted', orgId: org.id, email: customer, name: 'Jane' });
  return { partnerId: partner.id, orgId: org.id, domain, customer };
}

/** The form fields Mailgun posts for one message (without the signature). */
function mailgunForm(t: Tenant, over: Record<string, string> = {}, headers: [string, string][] = []): Record<string, string> {
  const id = over['Message-Id'] ?? `<${randomUUID()}@customer.test>`;
  const from = over.from ?? `Jane <${t.customer}>`;
  return {
    recipient: `support@${t.domain}`,
    sender: t.customer,
    from,
    subject: 'Printer broken',
    'body-plain': 'It does not print.',
    'stripped-text': 'It does not print.',
    'Message-Id': id,
    'message-headers': JSON.stringify([
      ['Authentication-Results', `mxa.mailgun.org; spf=pass smtp.mailfrom="${t.customer}"; dkim=pass header.d=customer.test; dmarc=pass header.from=customer.test`],
      ['From', from],
      ...headers,
    ]),
    ...over,
  };
}

const app = new Hono().route('/webhooks/tickets', emailWebhookRoutes);

async function post(fields: Record<string, string>, files: Record<string, File> = {}): Promise<number> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const token = randomUUID();
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [k, v] of Object.entries(files)) form.append(k, v);
  form.append('timestamp', timestamp);
  form.append('token', token);
  form.append('signature', createHmac('sha256', SIGNING_KEY).update(timestamp + token).digest('hex'));
  return (await app.request('/webhooks/tickets/email-inbound', { method: 'POST', body: form })).status;
}

const queue = () => getInboundEmailQueue();
const loseTheQueue = () => queue().obliterate({ force: true });

/** Run every queued job once, oldest first, as the worker would. Returns how many ran. */
async function runQueue(): Promise<number> {
  let ran = 0;
  for (;;) {
    const jobs = (await queue().getJobs(['waiting', 'delayed', 'prioritized'])).sort((a, b) => a.timestamp - b.timestamp);
    if (jobs.length === 0) return ran;
    for (const job of jobs) {
      await job.remove();
      await handleInboundEmail(job as never).catch(() => {});
      ran += 1;
    }
  }
}

const stored = () => admin().select().from(ticketEmailIntake).orderBy(asc(ticketEmailIntake.storedAt)) as Promise<Array<typeof ticketEmailIntake.$inferSelect>>;
/** Let the regular pass see what is stored now, without waiting for its minutes. */
const makeDue = () => admin().execute(sql`UPDATE ticket_email_intake SET next_attempt_at = now() - interval '1 second'`);
const ticketsOf = (t: Tenant) => admin().select().from(tickets).where(eq(tickets.partnerId, t.partnerId)).orderBy(asc(tickets.createdAt)) as Promise<Array<typeof tickets.$inferSelect>>;
const inboundOf = (t: Tenant) => admin().select().from(ticketEmailInbound).where(eq(ticketEmailInbound.partnerId, t.partnerId)).orderBy(asc(ticketEmailInbound.createdAt)) as Promise<Array<typeof ticketEmailInbound.$inferSelect>>;
const commentsOf = (ticketId: string) => admin().select().from(ticketComments).where(eq(ticketComments.ticketId, ticketId)).orderBy(asc(ticketComments.createdAt)) as Promise<Array<typeof ticketComments.$inferSelect>>;
const autoresponses = async () => (await getTicketEventsQueue().getJobs(['waiting', 'delayed'])).filter((j) => j.name === 'ticket.autoresponse');

/** Runs `fn` while the API's database role cannot connect: a Postgres outage as the API sees it. */
async function duringOutage<T>(fn: () => Promise<T>): Promise<T> {
  await admin().execute(sql`ALTER ROLE breeze_app NOLOGIN`);
  await admin().execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'breeze_app'`);
  try {
    return await fn();
  } finally {
    await admin().execute(sql`ALTER ROLE breeze_app LOGIN`);
  }
}

describe('incoming ticket mail is stored first (#15358)', () => {
  let t: Tenant;

  beforeEach(async () => {
    Object.assign(link, { failWith: null, lookupFails: false, lookups: 0 });
    Object.assign(graph, { answers: [], tries: 0 });
    await loseTheQueue();
    await getTicketEventsQueue().obliterate({ force: true });
    t = await tenant();
  });

  afterAll(async () => {
    await admin().execute(sql`ALTER ROLE breeze_app LOGIN`);
    await queue().close();
    await getTicketEventsQueue().close();
  });

  describe('the mail webhook', () => {
    it('stores the mail before it answers 202; the job carries only the id', async () => {
      expect(await post(mailgunForm(t, { subject: 'Stored first' }))).toBe(202);
      const rows = await stored();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ partnerId: t.partnerId, provider: 'mailgun', attempts: 0 });
      expect(rows[0]!.email.subject).toBe('Stored first');
      const jobs = await queue().getJobs(['waiting']);
      expect(jobs.map((j) => j.data)).toEqual([{ intakeId: rows[0]!.id }]);

      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await stored()).toEqual([]);
    });

    it('the job is lost: the regular pass makes the ticket', async () => {
      await post(mailgunForm(t));
      await loseTheQueue();
      expect(await runQueue()).toBe(0);
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      const made = await ticketsOf(t);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ subject: 'Printer broken', description: 'It does not print.' });
      expect(await stored()).toEqual([]);
    });

    it('a Postgres outage loses nothing: new mail gets 503, mail already accepted is finished afterwards', async () => {
      const accepted = mailgunForm(t, { subject: 'Before the outage' });
      const refused = mailgunForm(t, { subject: 'During the outage' });
      expect(await post(accepted)).toBe(202);
      await duringOutage(async () => {
        expect(await post(refused)).toBe(503);
        await runQueue();
      });
      await makeDue();
      // The mail service sends the refused message again.
      await vi.waitFor(async () => expect(await post(refused)).toBe(202), { timeout: 20_000, interval: 500 });
      // A pooled connection that died in the outage may still fail one more run.
      await vi.waitFor(async () => {
        await makeDue();
        await runInboundIntakePass();
        await runQueue();
        expect((await ticketsOf(t)).map((x) => x.subject).sort()).toEqual(['Before the outage', 'During the outage']);
      }, { timeout: 20_000, interval: 500 });
    }, 60_000);

    it('the error of a message that cannot be stored holds none of its content', async () => {
      await admin().execute(sql`REVOKE INSERT ON ticket_email_intake FROM breeze_app`);
      try {
        const err = await acceptInboundEmail(normalizeMailgunForm(mailgunForm(t, { subject: 'Private matter' }))).then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(InboundEmailNotStoredError);
        const shown = inspect(err, { depth: 10 });
        expect(shown).toContain('42501');
        for (const content of ['Private matter', 'It does not print', t.customer]) expect(shown).not.toContain(content);
      } finally {
        await admin().execute(sql`GRANT INSERT ON ticket_email_intake TO breeze_app`);
      }
    });

    it('the provider repeats a message before and after it is finished: one ticket', async () => {
      const form = mailgunForm(t);
      for (let i = 0; i < 3; i += 1) expect(await post(form)).toBe(202);
      expect(await stored()).toHaveLength(1);
      await runQueue();
      expect(await post(form)).toBe(202);
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await inboundOf(t)).toHaveLength(1);
      expect(await stored()).toEqual([]);
    });

    it('one message to two partners: each gets its ticket', async () => {
      const other = await tenant();
      const messageId = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': messageId }));
      await post(mailgunForm(other, { 'Message-Id': messageId }));
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await ticketsOf(other)).toHaveLength(1);
    });

    it('a Message-Id too long for the index of the inbound table still ends in a place staff see', async () => {
      const long = `<${Array.from({ length: 120 }, () => randomUUID()).join('')}@customer.test>`;
      expect(await post(mailgunForm(t, { 'Message-Id': long }))).toBe(202);
      expect(await post(mailgunForm(t, { 'Message-Id': long }))).toBe(202);
      await runQueue();
      expect(await stored()).toEqual([]);
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['failed']);
    });

    it('stores a message with an attachment, a NUL and half a surrogate pair, without the file', async () => {
      const form = mailgunForm(t, { subject: 'Odd \u0000 bytes \ud83d end', 'stripped-text': 'a\u0000b' });
      const file = new File([Buffer.alloc(2048, 7)], 'scan.pdf', { type: 'application/pdf' });
      expect(await post(form, { 'attachment-1': file })).toBe(202);
      const [row] = await stored();
      expect(JSON.stringify(row!.email).length).toBeLessThan(6_000);
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
    });

    it('stores no HTML and only the start of a very long text (#15400)', async () => {
      const html = `<p>${'h'.repeat(6 * 1024 * 1024)}</p>`;
      const long = 'x'.repeat(3 * 1024 * 1024);
      expect(await post(mailgunForm(t, { 'body-html': html, 'stripped-html': html, 'body-plain': long, 'stripped-text': `Hello ${long}` }))).toBe(202);
      const [row] = await stored();
      expect(row!.email.raw).not.toHaveProperty('body-html');
      expect(row!.email.raw).not.toHaveProperty('stripped-html');
      expect(row!.email.text).toHaveLength(MAX_STORED_TEXT_CHARS);
      expect(JSON.stringify(row!.email).length).toBeLessThan(1024 * 1024);
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      const [inbound] = await inboundOf(t);
      expect(JSON.stringify(inbound).length).toBeLessThan(1024 * 1024);
    });
  });

  describe('one effect, whatever is repeated', () => {
    it('two workers take the same row at the same time: one ticket, one acknowledgement', async () => {
      await post(mailgunForm(t));
      const [job] = await queue().getJobs(['waiting']);
      await Promise.all([handleInboundEmail(job as never), handleInboundEmail(job as never), handleInboundEmail(job as never)]);
      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await autoresponses()).toHaveLength(1);
      expect(await stored()).toEqual([]);
    });

    it('a worker that dies after the ticket and before the row is closed leaves no ticket, and the next run makes one', async () => {
      await post(mailgunForm(t));
      const [row] = await stored();
      const claimed = await claimIntake(row!.id);
      if (claimed.kind !== 'claimed') throw new Error(`not claimed: ${claimed.kind}`);
      await expect(completeIntake(claimed.claim, async () => {
        await processInboundEmail(claimed.claim.email, claimed.claim.generation);
        throw new Error('the worker died here');
      })).rejects.toThrow('the worker died here');
      expect(await ticketsOf(t)).toEqual([]);

      // Still claimed: neither the pass nor another worker takes it.
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toEqual([]);

      // The claim ends, the pass finds the row, and the late first worker changes nothing.
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second', next_attempt_at = now()`);
      const second = await claimIntake(row!.id);
      expect(second.kind).toBe('claimed');
      expect(await completeIntake(claimed.claim, () => processInboundEmail(claimed.claim.email, claimed.claim.generation))).toBe(false);
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second', next_attempt_at = now()`);
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await stored()).toEqual([]);
    });

    it('the ticket is undone when the row cannot be closed', async () => {
      await post(mailgunForm(t));
      await admin().execute(sql`REVOKE DELETE ON ticket_email_intake FROM breeze_app`);
      try {
        await runQueue();
        expect(await ticketsOf(t)).toEqual([]);
        expect(await inboundOf(t)).toEqual([]);
        expect(await stored()).toHaveLength(1);
      } finally {
        await admin().execute(sql`GRANT DELETE ON ticket_email_intake TO breeze_app`);
      }
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
    });

    it('the same mail through the address and through a mailbox at the same time: one ticket', async () => {
      const messageId = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': messageId }));
      const { email, generation } = await gmailMail(t, { messageId });
      await acceptInboundEmail(email, generation);
      const jobs = await queue().getJobs(['waiting']);
      expect(jobs).toHaveLength(2);
      await loseTheQueue();
      await Promise.all(jobs.map((j) => handleInboundEmail(j as never)));
      expect(await ticketsOf(t)).toHaveLength(1);
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect((await inboundOf(t)).map((r) => r.parseStatus).sort()).toEqual(['created', 'matched']);
    });

    it('the mailbox copy, received earlier, waits for the webhook copy that is being processed', async () => {
      const messageId = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': messageId }));
      const running = await claimIntake((await stored())[0]!.id);
      expect(running.kind).toBe('claimed');
      const { email, generation } = await gmailMail(t, { messageId, receivedAt: Date.now() - 60_000 });
      await acceptInboundEmail(email, generation);
      const copy = (await stored()).find((r) => r.provider === 'gmail')!;
      expect(await claimIntake(copy.id)).toEqual({ kind: 'waiting' });
    });

    it.each([
      ['a lost lock race', '40P01'], ['a statement timeout', '57014'], ['a session that was ended', '25P03'],
      ['too many connections', '53300'], ['a lost connection', '08006'], ['a server that stops', '57P01'], ['a full pool', 'pool'],
    ])('%s is tried again and does not go to the review queue', async (_what, code) => {
      await post(mailgunForm(t));
      link.failWith = code;
      await runQueue();
      expect(await inboundOf(t)).toEqual([]);
      expect(await stored()).toHaveLength(1);
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['created']);
    });
  });

  describe('order inside a conversation', () => {
    it('a reply waits for the first mail, then lands on its ticket', async () => {
      const first = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': first, subject: 'First' }));
      const reply = (n: number) => mailgunForm(t, { subject: 'Re: First', 'In-Reply-To': first, References: first, 'stripped-text': `reply ${n}` });
      await post(reply(1));
      await post(reply(2));
      const [m1] = await stored();

      // A worker has the first mail and is slow; the replies are run meanwhile.
      const slow = await claimIntake(m1!.id);
      if (slow.kind !== 'claimed') throw new Error(`not claimed: ${slow.kind}`);
      await runQueue();
      expect(await ticketsOf(t)).toEqual([]);
      expect(await stored()).toHaveLength(3);

      // It is stopped. After its claim the pass goes on, in order.
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second' WHERE claimed_until IS NOT NULL`);
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      const made = await ticketsOf(t);
      expect(made.map((x) => x.subject)).toEqual(['First']);
      expect((await commentsOf(made[0]!.id)).map((c) => c.content)).toEqual(['reply 1', 'reply 2']);
      expect(await stored()).toEqual([]);
    });

    it('the first mail queues the reply that waited for it, without another pass', async () => {
      const first = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': first, subject: 'First' }));
      const [firstJob] = await queue().getJobs(['waiting']);
      await post(mailgunForm(t, { subject: 'Re: First', 'In-Reply-To': first }));
      const replyJob = (await queue().getJobs(['waiting'])).find((j) => j.id !== firstJob!.id);
      await loseTheQueue();
      await handleInboundEmail(replyJob as never);
      expect(await stored()).toHaveLength(2);
      await handleInboundEmail(firstJob as never);
      expect(await runQueue()).toBe(1);
      expect(await stored()).toEqual([]);
      const made = await ticketsOf(t);
      expect(made.map((x) => x.subject)).toEqual(['First']);
      expect(await commentsOf(made[0]!.id)).toHaveLength(1);
    });

    it('two mails of one conversation keep their order when the mailbox lists the younger first', async () => {
      const first = `<${randomUUID()}@customer.test>`;
      const older = await gmailMail(t, { messageId: first, receivedAt: Date.now() - 120_000 });
      const younger = { ...older.email, providerMessageId: `${older.email.providerMessageId}-2`, messageId: `<${randomUUID()}@customer.test>`, inReplyTo: first, text: 'a reply',
        raw: { ...older.email.raw, internalDate: String(Date.now() - 60_000) } };
      await acceptInboundEmail(younger, older.generation);
      await acceptInboundEmail(older.email, older.generation);
      await runQueue();
      const made = await ticketsOf(t);
      expect(made).toHaveLength(1);
      expect((await commentsOf(made[0]!.id)).map((c) => c.content)).toEqual(['a reply']);
    });

    it('a ticket number in the subject ties two mails together, any other tag does not', async () => {
      await post(mailgunForm(t, { subject: 'Re: [T-2026-0001] Printer' }));
      await claimIntake((await stored())[0]!.id);
      await post(mailgunForm(t, { subject: 'Re: [T-2026-0001] Printer again' }));
      await post(mailgunForm(t, { subject: '[SERVER-001] disk full' }));
      await post(mailgunForm(t, { subject: '[SERVER-001] disk still full' }));
      const rows = await stored();
      const tagged = rows.filter((r) => r.email.subject.startsWith('[SERVER'));
      expect(await claimIntake(rows.find((r) => r.email.subject.endsWith('again'))!.id)).toEqual({ kind: 'waiting' });
      expect((await claimIntake(tagged[0]!.id)).kind).toBe('claimed');
      expect((await claimIntake(tagged[1]!.id)).kind).toBe('claimed');
    });

    it('mail of another conversation, or of another partner, does not wait', async () => {
      const first = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': first }));
      const [m1] = await stored();
      await claimIntake(m1!.id);
      const other = await tenant();
      await post(mailgunForm(other, { 'In-Reply-To': first, References: first }));
      await post(mailgunForm(t, { subject: 'Something else' }));
      await runQueue();
      expect(await ticketsOf(other)).toHaveLength(1);
      expect((await ticketsOf(t)).map((x) => x.subject)).toEqual(['Something else']);
    });
  });

  describe('the end of the line', () => {
    const age = (hours: number) => admin().execute(sql`UPDATE ticket_email_intake SET stored_at = now() - make_interval(hours => ${hours}), next_attempt_at = now()`);

    it('after a day the mail is not executed; staff find it in the review queue and can convert it', async () => {
      await post(mailgunForm(t, { subject: 'Too late' }));
      await loseTheQueue();
      await age(25);
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toEqual([]);
      expect(await stored()).toEqual([]);
      expect(await autoresponses()).toEqual([]);

      const review = await withSystemDbAccessContext(() => listEmailInboundQueue(t.partnerId, { page: 1, limit: 10 }));
      expect(review.data).toMatchObject([{ subject: 'Too late', fromAddress: t.customer, parseStatus: 'failed' }]);
      expect(review.data[0]!.error).toMatch(/24 hours/);
      await withSystemDbAccessContext(() => convertEmailInbound(t.partnerId, review.data[0]!.id, t.orgId, { kind: 'system', source: 'inbound_email', name: 'Test' } as never));
      expect((await ticketsOf(t)).map((x) => x.description)).toEqual(['It does not print.']);
    });

    it('too late: whatever would be a ticket or a comment goes to staff, everything else is decided as always', async () => {
      const settings = (inbound: Record<string, unknown>) => admin().update(partners).set({ settings: { ticketing: { inbound } } }).where(eq(partners.id, t.partnerId));
      const late = async (form: Record<string, string>) => {
        const before = (await inboundOf(t)).length;
        await post(form);
        await loseTheQueue();
        await age(25);
        await runInboundIntakePass();
        return (await inboundOf(t)).slice(before).map((r) => r.parseStatus);
      };
      const stranger = { from: 'Stranger <stranger@customer.test>', sender: 'stranger@customer.test' };

      const first = `<${randomUUID()}@customer.test>`;
      await post(mailgunForm(t, { 'Message-Id': first }));
      await runQueue();
      const [ticket] = await ticketsOf(t);
      const reply = () => mailgunForm(t, { subject: 'Re: Printer broken', 'In-Reply-To': first });
      expect(await late(reply())).toEqual(['failed']);
      await admin().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, ticket!.id));
      expect(await late(reply())).toEqual(['failed']);
      expect(await late(mailgunForm(t))).toEqual(['failed']);
      expect(await late(mailgunForm(t, { 'message-headers': '[]' }))).toEqual(['quarantined']);
      expect(await late(mailgunForm(t, stranger))).toEqual(['quarantined']);

      await settings({ unknownSenderMode: 'drop' });
      expect(await late(mailgunForm(t, stranger))).toEqual(['ignored']);
      await settings({ unknownSenderMode: 'triage', defaultTriageOrgId: t.orgId });
      expect(await late(mailgunForm(t, stranger))).toEqual(['failed']);
      await settings({ dropUnverifiedSenders: true });
      expect(await late(mailgunForm(t, { 'message-headers': '[]' }))).toEqual(['ignored']);
      await settings({ enabled: false });
      expect(await late(mailgunForm(t))).toEqual(['ignored']);

      await settings({});
      await admin().insert(customerEmailDomains).values({ partnerId: t.partnerId, orgId: t.orgId, domain: 'customer.test', autoCreateContact: true });
      expect(await late(mailgunForm(t, stranger))).toEqual(['failed']);
      expect(await admin().select().from(contacts).where(eq(contacts.orgId, t.orgId))).toEqual([]);

      expect(await ticketsOf(t)).toHaveLength(1);
      expect(await commentsOf(ticket!.id)).toEqual([]);
    });

    it('a message that cannot be moved there waits its turn and does not hold up the others', async () => {
      await post(mailgunForm(t, { subject: 'Stuck' }));
      await post(mailgunForm(t, { subject: 'Behind it' }));
      await loseTheQueue();
      await age(25);
      const stuck = (await stored()).find((r) => r.email.subject === 'Stuck')!.id;
      const claimed = await claimIntake(stuck, { overdue: true });
      if (claimed.kind !== 'claimed') throw new Error(`not claimed: ${claimed.kind}`);
      await releaseIntake(claimed.claim, new Error('cannot be recorded'));
      expect(await listSpentIntake(10)).toEqual([(await stored()).find((r) => r.email.subject === 'Behind it')!.id]);
      await runInboundIntakePass();
      expect((await stored()).map((r) => r.id)).toEqual([stuck]);
      await makeDue();
      await runInboundIntakePass();
      expect(await stored()).toEqual([]);
    });

    it('the reason names the files that stayed in the mailbox, and only then', async () => {
      const files = 'Its attachments are still in the mailbox.';
      const m365 = await m365Mailbox(t);
      await acceptInboundEmail(m365.mail('with files', { hasAttachments: true }), m365.generation);
      await acceptInboundEmail(m365.mail('without files'), m365.generation);
      const gmail = await gmailMail(t);
      await acceptInboundEmail({ ...gmail.email, subject: 'gmail with a file', attachments: [{ filename: 'a.pdf', contentType: 'application/pdf', size: 1, skipReason: 'provider_unsupported' }] }, gmail.generation);
      await post(mailgunForm(t, { subject: 'by the address' }));
      await loseTheQueue();
      await age(25);
      await runInboundIntakePass();
      const reasons: Record<string, string> = Object.fromEntries((await inboundOf(t)).map((x) => [x.subject ?? '', x.error ?? '']));
      expect(reasons['with files']).toContain(files);
      expect(reasons['gmail with a file']).toContain(files);
      expect(reasons['without files']).not.toContain(files);
      expect(reasons['by the address']).not.toContain(files);
      expect(Object.values(reasons).every((x) => x.startsWith('Not processed within 24 hours.'))).toBe(true);
    });

    it('after two days a message that still cannot be moved is recorded without any matching, and is gone', async () => {
      await post(mailgunForm(t, { subject: 'Never moved' }));
      await loseTheQueue();
      link.lookupFails = true;
      await age(47);
      await runInboundIntakePass();
      expect(await stored()).toHaveLength(1);
      expect(await inboundOf(t)).toEqual([]);

      await age(49);
      await runInboundIntakePass();
      expect(await stored()).toEqual([]);
      expect(await inboundOf(t)).toMatchObject([{ subject: 'Never moved', parseStatus: 'failed', ticketId: null }]);
      expect((await inboundOf(t))[0]!.error).toMatch(/^Not processed within 24 hours\./);
    });

    it('after two days, one whose move stopped its worker is not tried that way again', async () => {
      await post(mailgunForm(t));
      await loseTheQueue();
      await age(49);
      expect((await claimIntake((await stored())[0]!.id, { overdue: true })).kind).toBe('claimed');
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second'`);
      await runInboundIntakePass();
      expect(link.lookups).toBe(0);
      expect((await inboundOf(t)).map((x) => x.parseStatus)).toEqual(['failed']);
      expect(await stored()).toEqual([]);
    });

    it('two days old and never looked at, because no worker ran: decided as always first', async () => {
      await post(mailgunForm(t, {}, [['Auto-Submitted', 'auto-replied']]));
      await loseTheQueue();
      await age(72);
      await runInboundIntakePass();
      expect((await inboundOf(t)).map((x) => x.parseStatus)).toEqual(['ignored']);
    });

    it('the last way out keeps the rules about whose mail it is', async () => {
      const { email, generation } = await gmailMail(t);
      await acceptInboundEmail(email, generation);
      const m365 = await m365Mailbox(t);
      await acceptInboundEmail(m365.mail('stays'), m365.generation);
      await loseTheQueue();
      await admin().delete(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, generation.connectionId));
      link.lookupFails = true;
      await age(49);
      for (const row of await stored()) await claimIntake(row.id, { overdue: true });
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second'`);
      await runInboundIntakePass();
      expect(await stored()).toEqual([]);
      expect((await inboundOf(t)).map((x) => [x.subject, x.parseStatus])).toEqual([['stays', 'failed']]);
    });

    it('after too many attempts it goes to the review queue as well', async () => {
      await post(mailgunForm(t));
      await loseTheQueue();
      await admin().execute(sql`UPDATE ticket_email_intake SET attempts = 100, next_attempt_at = now()`);
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toEqual([]);
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['failed']);
    });

    it('the pass that follows the last failed attempt shows it to staff', async () => {
      await post(mailgunForm(t));
      await admin().execute(sql`UPDATE ticket_email_intake SET attempts = 11`);
      link.failWith = '57014';
      await runQueue();
      await runInboundIntakePass();
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['failed']);
      expect(await stored()).toEqual([]);
    });

    it('a message that stops its worker every time gets four attempts, not twelve', async () => {
      await post(mailgunForm(t));
      const id = (await stored())[0]!.id;
      let started = 0;
      while ((await claimIntake(id)).kind === 'claimed') {
        started += 1;
        await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second'`);
      }
      expect(started).toBe(4);
      await makeDue();
      await runInboundIntakePass();
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['failed']);
    });

    it('an automatic reply or a bounce that waited too long is dropped, as on arrival, and answers nobody', async () => {
      await post(mailgunForm(t, {}, [['Auto-Submitted', 'auto-replied']]));
      await post(mailgunForm(t, { sender: '' }));
      await loseTheQueue();
      await age(25);
      await runInboundIntakePass();
      expect((await inboundOf(t)).map((r) => r.parseStatus)).toEqual(['ignored', 'ignored']);
      expect(await autoresponses()).toEqual([]);
    });
  });

  it('decides about a message that waited exactly as about one that did not', async () => {
    const expected = ['created', 'quarantined', 'quarantined', 'quarantined', 'ignored', 'ignored', 'ignored', 'created', 'quarantined'];
    const variants: Array<(x: Tenant) => Record<string, string>> = [
      (x) => mailgunForm(x),
      // DMARC did not pass.
      (x) => mailgunForm(x, { 'message-headers': JSON.stringify([['Authentication-Results', 'mxa.mailgun.org; dmarc=fail header.from=customer.test']]) }),
      // No verdict at all.
      (x) => mailgunForm(x, { 'message-headers': '[]' }),
      // The verdict is for another domain than From.
      (x) => mailgunForm(x, { from: `Jane <${x.customer.replace('customer.test', 'elsewhere.test')}>` }),
      (x) => mailgunForm(x, {}, [['Auto-Submitted', 'auto-replied']]),
      (x) => mailgunForm(x, { sender: '<>' }),
      (x) => mailgunForm(x, {}, [['X-Breeze-Outbound', '1']]),
      (x) => mailgunForm(x, {}, [['Precedence', 'bulk'], ['X-Loop', 'x']]),
      // Verified, but nobody this partner knows.
      (x) => mailgunForm(x, { from: 'Stranger <stranger@customer.test>', sender: 'stranger@customer.test' }),
    ];
    const outcome = async (x: Tenant) => (await inboundOf(x)).map((r) => ({
      status: r.parseStatus, error: r.error?.replaceAll(x.customer, 'the customer') ?? null, senderVerified: r.senderVerified, ticket: r.ticketId !== null,
      loop: { ...(r.loopHeaders as object), from: null, messageId: null },
    }));
    for (const [i, variant] of variants.entries()) {
      const at = await tenant();
      const later = await tenant();
      await getTicketEventsQueue().obliterate({ force: true });
      await withSystemDbAccessContext(() => processInboundEmail(normalizeMailgunForm(variant(at))));
      const answeredAtOnce = (await autoresponses()).length;
      await getTicketEventsQueue().obliterate({ force: true });
      expect(await post(variant(later))).toBe(202);
      await loseTheQueue();
      await admin().execute(sql`UPDATE ticket_email_intake SET stored_at = now() - interval '23 hours', received_at = now() - interval '23 hours', next_attempt_at = now()`);
      await runInboundIntakePass();
      await runQueue();
      expect(await outcome(later), `variant ${i}`).toEqual(await outcome(at));
      expect((await outcome(later)).map((o) => o.status), `variant ${i}`).toEqual([expected[i]]);
      expect((await autoresponses()).length, `variant ${i}`).toBe(answeredAtOnce);
    }
  }, 60_000);

  describe('mail that got stuck in the queue before this release', () => {
    /** A job of the old shape whose attempts are used up. */
    async function oldFailedJob(data: NormalizedInboundEmail | InboundEmailJobData, ageHours: number) {
      const job = await queue().add('process', data as never, { timestamp: Date.now() - ageHours * 3_600_000, attempts: 1 });
      const token = randomUUID();
      const active = await (await import('bullmq')).Job.fromId(queue() as never, job.id!);
      // Move it the way a worker does: take it, then fail it for good.
      const { Worker } = await import('bullmq');
      const { getBullMQConnection } = await import('../../services/redis');
      const w = new Worker(queue().name, undefined, { connection: getBullMQConnection(), autorun: false });
      const taken = await w.getNextJob(token);
      expect(taken?.id).toBe(active!.id);
      await taken!.moveToFailed(new Error('database is down'), token, false);
      await w.close();
    }

    it('the pass makes a ticket of a young one and shows an old one to staff', async () => {
      await oldFailedJob(normalizeMailgunForm(mailgunForm(t, { subject: 'Yesterday' })), 48);
      await oldFailedJob(normalizeMailgunForm(mailgunForm(t, { subject: 'An hour ago' })), 1);
      expect(await queue().getFailedCount()).toBe(2);
      await runInboundIntakePass();
      await runQueue();
      expect((await ticketsOf(t)).map((x) => x.subject)).toEqual(['An hour ago']);
      expect((await inboundOf(t)).filter((r) => r.parseStatus === 'failed').map((r) => r.subject)).toEqual(['Yesterday']);
      expect(await queue().getFailedCount()).toBe(0);
    });

    it('mail of a mailbox keeps the mailbox it came from', async () => {
      const { email, generation } = await gmailMail(t);
      await oldFailedJob({ email, mailboxGeneration: generation }, 1);
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
    });

    it('a job that cannot be stored stays, and the ones behind it are taken; one of a purged partner is dropped', async () => {
      const { email, generation } = await gmailMail(t);
      await oldFailedJob(normalizeMailgunForm(mailgunForm(t, { subject: 'Behind them' })), 1);
      await oldFailedJob({ email: null } as never, 1);
      await oldFailedJob({ email, mailboxGeneration: { ...generation, partnerId: randomUUID() } }, 1);
      await runInboundIntakePass();
      await runQueue();
      expect((await ticketsOf(t)).map((x) => x.subject)).toEqual(['Behind them']);
      expect(await queue().getFailedCount()).toBe(1);
      await loseTheQueue();
    });
  });

  describe('a connected mailbox', () => {
    it('the job is lost after the cursor moved: the pass makes the ticket', async () => {
      const { email, generation } = await gmailMail(t);
      await acceptInboundEmail(email, generation);
      await loseTheQueue();
      await makeDue();
      await runInboundIntakePass();
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(1);
    });

    it('Microsoft 365: two messages become two tickets, their files stay announced, and a finished one is not stored again', async () => {
      const mailbox = await m365Mailbox(t);
      await acceptInboundEmail(mailbox.mail('one', { hasAttachments: true }), mailbox.generation);
      expect((await stored())[0]!.email).toMatchObject({ hasAttachments: true, attachments: [] });
      await acceptInboundEmail(mailbox.mail('two'), mailbox.generation);
      await admin().execute(sql`UPDATE ticket_email_intake SET email = jsonb_set(email, '{hasAttachments}', 'false')`);
      await runQueue();
      expect((await ticketsOf(t)).map((x) => x.subject).sort()).toEqual(['one', 'two']);
      await acceptInboundEmail(mailbox.mail('one'), mailbox.generation);
      expect(await stored()).toEqual([]);
      await acceptInboundEmail(mailbox.mail('three'), mailbox.generation);
      await runQueue();
      expect(await ticketsOf(t)).toHaveLength(3);
    });

    describe('whose connection was switched off or replaced while its mail waits', () => {
      const passAndRun = async (hours = 0) => {
        await admin().execute(sql`UPDATE ticket_email_intake SET stored_at = now() - make_interval(hours => ${hours}), next_attempt_at = now()`);
        await runInboundIntakePass();
        await runQueue();
      };
      const settingsOf = (x: Tenant, inbound: Record<string, unknown>) => admin().update(partners).set({ settings: { ticketing: { inbound } } }).where(eq(partners.id, x.partnerId));
      const mailFrom = {
        gmail: (x: Tenant) => gmailMail(x),
        m365: async (x: Tenant) => {
          const mailbox = await m365Mailbox(x);
          return { email: mailbox.mail('Printer broken'), generation: mailbox.generation };
        },
      };
      /** The connect flow again, on the same address: a new generation on the same row. */
      const reconnect = {
        gmail: async (g: MailboxGenerationContext) => {
          await admin().update(ticketMailboxConnections)
            .set({ status: 'connected', consentAttemptId: randomUUID() }).where(eq(ticketMailboxConnections.id, g.connectionId));
        },
        m365: async (g: MailboxGenerationContext) => {
          const [row] = await admin().select().from(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, g.connectionId));
          const pending = await withSystemDbAccessContext(() => createPendingConnection({
            partnerId: g.partnerId, mailboxAddress: row.mailboxAddress, displayName: null, createdBy: null,
          }));
          expect(pending.id).toBe(g.connectionId);
          await withSystemDbAccessContext(() => bindVerifiedTenant(pending.id, g.partnerId, pending.consentAttemptId, g.tenantId!, {
            microsoftOid: randomUUID(), breezeUserId: null,
          }));
        },
      };

      describe.each(['gmail', 'm365'] as const)('%s', (provider) => {
        it.each([
          ['switched off', 0, false], ['switched off, and the mail waited too long', 25, false],
          ['switched off and connected again', 0, true], ['connected again, and the mail waited too long', 25, true],
        ])('%s: staff get the mail; no ticket, no reply', async (_what, hours, again) => {
          const other = await tenant();
          const { email, generation } = await mailFrom[provider](t);
          await acceptInboundEmail(email, generation);
          await loseTheQueue();
          expect(await withSystemDbAccessContext(() => disableConnection(generation.connectionId, generation.partnerId))).toBe(true);
          if (again) await reconnect[provider](generation);
          await passAndRun(hours);

          expect(await stored()).toEqual([]);
          expect(await ticketsOf(t)).toEqual([]);
          expect(await autoresponses()).toEqual([]);
          const review = await withSystemDbAccessContext(() => listEmailInboundQueue(t.partnerId, { page: 1, limit: 10 }));
          expect(review.data).toMatchObject([{ subject: 'Printer broken', parseStatus: 'failed' }]);
          expect(review.data[0]!.error).toMatch(/^Its mailbox was disconnected or connected again/);
          expect(await inboundOf(other)).toEqual([]);

          // The mailbox lists the message once more under the new connection: nothing is added.
          const [now] = await admin().select().from(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, generation.connectionId));
          await acceptInboundEmail(email, { ...generation, consentAttemptId: now.consentAttemptId });
          await runQueue();
          expect(await inboundOf(t)).toHaveLength(1);
          expect(await ticketsOf(t)).toEqual([]);
        });

        it('another partner connects the same address: the mail stays with the partner it was stored for', async () => {
          const { email, generation } = await mailFrom[provider](t);
          await acceptInboundEmail(email, generation);
          await loseTheQueue();
          await withSystemDbAccessContext(() => disableConnection(generation.connectionId, generation.partnerId));
          const other = await tenant();
          await admin().insert(partnerInboundDomains).values({ partnerId: other.partnerId, domain: email.to.split('@')[1], provider: 'mailgun', verificationStatus: 'verified' })
            .onConflictDoNothing();
          await admin().insert(ticketMailboxConnections).values(provider === 'gmail'
            ? { partnerId: other.partnerId, provider, orgId: other.orgId, googleAccountSub: randomUUID(), mailboxAddress: email.to, status: 'connected', historyId: 'H1' }
            : { partnerId: other.partnerId, provider, mailboxAddress: email.to, status: 'pending_consent' });
          await passAndRun();
          expect((await inboundOf(t)).map((x) => x.parseStatus)).toEqual(['failed']);
          expect(await inboundOf(other)).toEqual([]);
          expect(await ticketsOf(other)).toEqual([]);
        });
      });

      it('a row whose mailbox belongs to another partner than the row says is not recorded for either', async () => {
        const other = await tenant();
        const { email, generation } = await gmailMail(t);
        await acceptInboundEmail(email, { ...generation, partnerId: other.partnerId });
        await loseTheQueue();
        await passAndRun();
        await acceptInboundEmail(email, generation);
        await loseTheQueue();
        await admin().update(ticketEmailIntake).set({ partnerId: other.partnerId });
        await admin().update(ticketMailboxConnections).set({ consentAttemptId: randomUUID() });
        await passAndRun();
        expect(await stored()).toEqual([]);
        expect([...await inboundOf(t), ...await inboundOf(other)]).toEqual([]);
        expect([...await ticketsOf(t), ...await ticketsOf(other)]).toEqual([]);
      });

      it('everything else is decided as always: a bounce is dropped, an unverified sender is quarantined', async () => {
        const run = async (over: Partial<NormalizedInboundEmail>) => {
          const { email, generation } = await gmailMail(t);
          await acceptInboundEmail({ ...email, ...over }, generation);
          await loseTheQueue();
          await withSystemDbAccessContext(() => disableConnection(generation.connectionId, generation.partnerId));
          const before = (await inboundOf(t)).length;
          await passAndRun();
          return (await inboundOf(t)).slice(before).map((x) => x.parseStatus);
        };
        expect(await run({ returnPath: '<>' })).toEqual(['ignored']);
        expect(await run({ senderAuth: undefined })).toEqual(['quarantined']);
        await settingsOf(t, { enabled: false });
        expect(await run({})).toEqual(['ignored']);
        expect(await ticketsOf(t)).toEqual([]);
      });

      it('nothing is recorded when the mailbox was erased with its organization, and nobody sees mail of a partner that is gone', async () => {
        const erased = await gmailMail(t);
        await acceptInboundEmail(erased.email, erased.generation);
        await loseTheQueue();
        await admin().delete(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, erased.generation.connectionId));
        await passAndRun();
        expect(await stored()).toEqual([]);
        expect(await inboundOf(t)).toEqual([]);

        const left = await gmailMail(t);
        await acceptInboundEmail(left.email, left.generation);
        await loseTheQueue();
        await withSystemDbAccessContext(() => disableConnection(left.generation.connectionId, t.partnerId));
        await admin().update(partners).set({ status: 'churned' }).where(eq(partners.id, t.partnerId));
        await passAndRun();
        expect((await inboundOf(t)).map((x) => x.parseStatus)).toEqual(['skipped']);
      });
    });
  });

  describe('the files of a Microsoft 365 message', () => {
    const accept = async () => {
      const mailbox = await m365Mailbox(t);
      await acceptInboundEmail(mailbox.mail('With a file', { hasAttachments: true }), mailbox.generation);
      return (await stored())[0]!.id;
    };
    const run = (id: string) => handleInboundEmail({ data: { intakeId: id } } as never).catch(() => {});
    const files = () => admin().select().from(ticketAttachments) as Promise<Array<{ originalFilename: string }>>;

    it('the claim after a stopped worker is not the last fetch', async () => {
      const id = await accept();
      expect((await claimIntake(id)).kind).toBe('claimed');
      await admin().execute(sql`UPDATE ticket_email_intake SET claimed_until = now() - interval '1 second'`);
      graph.answers = ['down', 'files'];
      await run(id);
      expect(await ticketsOf(t)).toEqual([]);
      await run(id);
      expect(await ticketsOf(t)).toHaveLength(1);
      expect((await files()).map((f) => f.originalFilename)).toEqual(['scan.pdf']);
    });

    it('faults of the database after a good fetch do not use up its tries', async () => {
      const id = await accept();
      graph.answers = ['files', 'files', 'files', 'down', 'files'];
      for (let i = 0; i < 3; i += 1) {
        link.failWith = '57014';
        await run(id);
      }
      await run(id);
      expect(await ticketsOf(t)).toEqual([]);
      await run(id);
      expect(await ticketsOf(t)).toHaveLength(1);
      expect((await files()).map((f) => f.originalFilename)).toEqual(['scan.pdf']);
    });

    it('after three failed fetches the ticket comes without them and says so', async () => {
      const id = await accept();
      graph.answers = ['down', 'down', 'down', 'files'];
      await run(id);
      await run(id);
      expect(await ticketsOf(t)).toEqual([]);
      await run(id);
      expect(graph.tries).toBe(3);
      const [ticket] = await ticketsOf(t);
      expect(ticket!.description).toMatch(/attachment/i);
      expect(await files()).toEqual([]);
    });
  });

  describe('who can read it', () => {
    const partnerContext = (x: Tenant): DbAccessContext => ({
      scope: 'partner', orgId: null, accessibleOrgIds: [x.orgId], accessiblePartnerIds: [x.partnerId], currentPartnerId: x.partnerId, userId: null,
    } as DbAccessContext);
    const orgContext = (x: Tenant): DbAccessContext => ({
      scope: 'organization', orgId: x.orgId, accessibleOrgIds: [x.orgId], accessiblePartnerIds: [], currentPartnerId: x.partnerId, userId: null,
    } as DbAccessContext);

    it('no tenant session, not even the partner whose mail it is', async () => {
      await post(mailgunForm(t));
      const id = (await stored())[0]!.id;
      for (const ctx of [partnerContext(t), orgContext(t)]) {
        expect(await withDbAccessContext(ctx, async () => appPool.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake))).toEqual([]);
        expect(await withDbAccessContext(ctx, async () => appPool.delete(ticketEmailIntake).where(eq(ticketEmailIntake.id, id)).returning({ id: ticketEmailIntake.id }))).toEqual([]);
        await expect(withDbAccessContext(ctx, async () => appPool.insert(ticketEmailIntake).values({
          partnerId: t.partnerId, provider: 'mailgun', providerMessageId: 'x', dedupeKey: randomUUID(), email: {} as never,
        }))).rejects.toMatchObject({ cause: { code: '42501' } });
      }
      expect(await withSystemDbAccessContext(async () => appPool.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake))).toEqual([{ id }]);
    });

    it('a partner purge removes what still waits', async () => {
      const other = await tenant();
      await post(mailgunForm(t));
      await post(mailgunForm(other));
      await cascadeDeletePartner(t.partnerId, randomUUID());
      expect(await admin().select({ id: partners.id }).from(partners).where(eq(partners.id, t.partnerId))).toEqual([]);
      expect((await stored()).map((r) => r.partnerId)).toEqual([other.partnerId]);
    });
  });
});

/** A verified message from the partner's customer, read from a connected Gmail mailbox. */
async function gmailMail(t: Tenant, over: { messageId?: string; receivedAt?: number } = {}): Promise<{ email: NormalizedInboundEmail; generation: MailboxGenerationContext }> {
  const sub = randomUUID();
  const mailboxAddress = `help-${sub.slice(0, 8)}@msp.test`;
  const [conn] = await admin().insert(ticketMailboxConnections).values({
    partnerId: t.partnerId, provider: 'gmail', orgId: t.orgId, googleAccountSub: sub, mailboxAddress, status: 'connected', historyId: 'H1',
  }).returning();
  const { normalizeGmailMessage } = await import('../../services/ticketMailbox/normalizeGmailMessage');
  const id = randomUUID();
  const email = normalizeGmailMessage({
    id, threadId: id, internalDate: String(over.receivedAt ?? Date.now()), labelIds: ['INBOX'],
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: `Jane <${t.customer}>` },
        { name: 'To', value: mailboxAddress },
        { name: 'Subject', value: 'Printer broken' },
        { name: 'Message-ID', value: over.messageId ?? `<${id}@customer.test>` },
        { name: 'Return-Path', value: `<${t.customer}>` },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=pass; dkim=pass; dmarc=pass header.from=customer.test' },
      ],
      body: { data: Buffer.from('It does not print.', 'utf8').toString('base64url') },
    },
  }, t.partnerId, mailboxAddress, sub);
  return {
    email,
    generation: { provider: 'gmail', connectionId: conn.id, partnerId: t.partnerId, tenantId: null, consentAttemptId: conn.consentAttemptId },
  };
}

/** A connected Microsoft 365 mailbox of the partner, and verified mail from its customer in it. */
async function m365Mailbox(t: Tenant) {
  const tenantId = randomUUID();
  const mailboxAddress = `support-${tenantId.slice(0, 8)}@msp.test`;
  await admin().insert(ticketMailboxTenantOwnerships).values({ tenantId, partnerId: t.partnerId, verifiedMicrosoftOid: randomUUID() });
  const [conn] = await admin().insert(ticketMailboxConnections).values({
    partnerId: t.partnerId, provider: 'm365', tenantId, mailboxAddress, status: 'connected',
  }).returning();
  const { normalizeGraphMessage } = await import('../../services/ticketMailbox/normalizeGraphMessage');
  const mail = (subject: string, over: { hasAttachments?: boolean } = {}): NormalizedInboundEmail => normalizeGraphMessage({
    id: `graph-${tenantId}-${subject}`, internetMessageId: `<${subject}-${tenantId}@customer.test>`, subject,
    receivedDateTime: new Date().toISOString(), hasAttachments: over.hasAttachments ?? false,
    from: { emailAddress: { address: t.customer, name: 'Jane' } },
    toRecipients: [{ emailAddress: { address: mailboxAddress } }],
    body: { contentType: 'text', content: subject }, bodyPreview: subject,
    internetMessageHeaders: [{ name: 'Authentication-Results', value: 'msp.test; spf=pass; dkim=pass; dmarc=pass' }],
  }, t.partnerId, mailboxAddress);
  const generation: MailboxGenerationContext = {
    provider: 'm365', connectionId: conn.id, partnerId: t.partnerId, tenantId, consentAttemptId: conn.consentAttemptId,
  };
  return { mail, generation };
}
