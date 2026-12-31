/**
 * `mail_links` on real Postgres: who may read it, single use, taking over a dead
 * attempt, the limit of two mails, and the pass that finds unsent mails.
 * The public routes are covered in mailLinkDurability.integration.test.ts.
 */
import './setup';

const mailer = vi.hoisted(() => ({ configured: true }));
vi.mock('../../services/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/email')>()),
  getEmailService: () => (mailer.configured ? {} : null),
}));

const captured = vi.hoisted(() => ({ errors: [] as Error[] }));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureException: (error: Error) => { captured.errors.push(error); },
}));

import { randomBytes } from 'node:crypto';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import { mailLinks, portalUsers, users, type MailLinkRow } from '../../db/schema';
import { AUTH_EMAIL_QUEUE } from '../../services/authEmailQueue';
import { EmailTransportError } from '../../services/email';
import {
  attachToken,
  createMailLink,
  deliverMailLink,
  hashMailLinkToken,
  mailCooldownUntil,
  peekMailLink,
  requestMailLink,
  takeMailLink,
  type MailLinkHandler,
} from '../../services/mailLinks';
import { passwordResetMail } from '../../services/mailLinks/passwordResetMail';
import { claimMail, settleMail, withMailLinks } from '../../services/mailLinks/store';
import { sweepMailLinks } from '../../services/mailLinks/sweep';
import { getBullMQConnection } from '../../services/redis';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getAppDb, getTestDb, getTestRedis } from './setup';

const admin = () => getTestDb();
const token = () => randomBytes(32).toString('base64url');
const row = async (id: string) => (await admin().select().from(mailLinks).where(eq(mailLinks.id, id)))[0] as MailLinkRow | undefined;
const age = (id: string, column: 'created_at' | 'mail_claimed_at' | 'mail_until' | 'expires_at' | 'mail_not_before', seconds: number) =>
  admin().execute(sql`UPDATE mail_links SET ${sql.identifier(column)} = now() - make_interval(secs => ${seconds}) WHERE id = ${id}`);

const queue = new Queue(AUTH_EMAIL_QUEUE, { connection: getBullMQConnection() });
afterAll(() => queue.close());
const queuedIds = async () => (await queue.getJobs(['waiting', 'delayed', 'prioritized'])).map((job) => (job.data as { id: string }).id);

const requestReset = (address = `a-${token().slice(0, 8)}@example.com`) =>
  requestMailLink({ purpose: 'password_reset', address, mail: { email: address } });

beforeEach(() => { mailer.configured = true; captured.errors.length = 0; });

/** A handler that makes a link and records what it mailed. */
function mailing(sent: string[], send: () => Promise<void> = async () => undefined): MailLinkHandler {
  return async (claim) => {
    const raw = token();
    if (!(await attachToken(claim, raw, { userId: 'u' }))) return { kind: 'dropped' };
    return { kind: 'mail', send: async () => { await send(); sent.push(raw); } };
  };
}

/** Fail every statement of one kind on `table` until the returned function is called. */
async function breakTable(table: 'mail_links' | 'users', operation: 'DELETE' | 'UPDATE'): Promise<() => Promise<unknown>> {
  await admin().execute(sql.raw(`
    CREATE OR REPLACE FUNCTION test_mail_link_break() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$;
    CREATE TRIGGER test_mail_link_break BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION test_mail_link_break();
  `));
  return () => admin().execute(sql.raw(`DROP TRIGGER IF EXISTS test_mail_link_break ON ${table}; DROP FUNCTION IF EXISTS test_mail_link_break()`));
}

describe('who can read and write mail_links', () => {
  it('a tenant session sees no row and cannot write one', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const user = await createUser({ partnerId: partner.id, orgId: org.id, status: 'invited' });
    const link = await createMailLink({ subject: { purpose: 'staff_invite', userId: user.id }, claims: {}, token: token(), delivery: 'caller' });
    const context = {
      scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: user.id,
    };

    expect(await withDbAccessContext(context, () => db.select().from(mailLinks))).toEqual([]);
    expect(await withDbAccessContext(context, () => db.update(mailLinks).set({ endedAt: new Date() }).returning())).toEqual([]);
    expect(await withDbAccessContext(context, () => db.delete(mailLinks).returning())).toEqual([]);
    await expect(withDbAccessContext(context, () => db.insert(mailLinks).values({
      purpose: 'staff_invite', userId: user.id, tokenHash: hashMailLinkToken('forged'), expiresAt: new Date(Date.now() + 60_000), mailUntil: new Date(),
    }))).rejects.toMatchObject({ cause: { code: '42501' } });
    expect((await row(link.id))?.endedAt).toBeNull();
  });

  it('a connection without any scope sees nothing', async () => {
    await requestReset();
    expect(await getAppDb().select().from(mailLinks)).toEqual([]);
  });

  it('inside a staff request, the scope is raised for the row only and set back', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, status: 'invited' });
    const context = { scope: 'partner' as const, orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partner.id], userId: user.id };
    await withDbAccessContext(context, async () => {
      const link = await createMailLink({ subject: { purpose: 'staff_invite', userId: user.id }, claims: {}, token: token(), delivery: 'mail' });
      expect(await db.select().from(mailLinks)).toEqual([]);
      // A failing write rolls its savepoint back, the scope included, and the request goes on.
      await expect(createMailLink({
        subject: { purpose: 'staff_invite', userId: '00000000-0000-4000-8000-000000000000' }, claims: {}, token: token(), delivery: 'mail',
      })).rejects.toThrow();
      expect(await db.select().from(mailLinks)).toEqual([]);
      const [scope] = await db.execute<{ scope: string }>(sql`SELECT current_setting('breeze.scope', true) AS scope`);
      expect(scope!.scope).toBe('partner');
      await settleMail(link, { kind: 'sent' });
    });
    expect(await admin().select().from(mailLinks)).toHaveLength(1);
  });

  it('the rows of an invitation go with the account', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, status: 'invited' });
    const link = await createMailLink({ subject: { purpose: 'staff_invite', userId: user.id }, claims: {}, token: token(), delivery: 'caller' });
    await admin().delete(users).where(eq(users.id, user.id));
    expect(await row(link.id)).toBeUndefined();
  });
});

describe('what a row gives away', () => {
  it('holds neither the token, nor the address, nor anything of a sign-up in readable form', async () => {
    const address = 'readable.person@example.com';
    const id = await requestMailLink({ purpose: 'signup', address, mail: { companyName: 'Readable Company', passwordHash: '$argon2id$readable' } });
    const claim = (await claimMail(id))!;
    const raw = token();
    await attachToken(claim, raw, { email: address });
    const stored = JSON.stringify(await row(id));
    for (const secret of [raw, address, 'readable.person', 'Readable Company', '$argon2id$readable']) expect(stored).not.toContain(secret);
    expect(stored).toContain(hashMailLinkToken(raw));
  });

  it('refuses a payload that was moved from another row', async () => {
    const [mine, theirs] = [token(), token()];
    const a = await createMailLink({ subject: { purpose: 'password_reset', address: 'a@example.com' }, claims: { userId: 'a' }, token: mine, delivery: 'caller' });
    const b = await createMailLink({ subject: { purpose: 'password_reset', address: 'b@example.com' }, claims: { userId: 'b' }, token: theirs, delivery: 'caller' });
    await admin().update(mailLinks).set({ payload: (await row(b.id))!.payload }).where(eq(mailLinks.id, a.id));
    expect(await takeMailLink('password_reset', hashMailLinkToken(mine))).toEqual({ status: 'refused' });
  });

  it('refuses a token or a lifetime that was changed in the table', async () => {
    const [mine, forged] = [token(), token()];
    const a = await createMailLink({ subject: { purpose: 'password_reset', address: 'a@example.com' }, claims: { userId: 'a' }, token: mine, delivery: 'caller' });
    await admin().update(mailLinks).set({ tokenHash: hashMailLinkToken(forged) }).where(eq(mailLinks.id, a.id));
    expect(await peekMailLink('password_reset', hashMailLinkToken(forged))).toEqual({ status: 'refused' });
    await admin().update(mailLinks).set({ tokenHash: hashMailLinkToken(mine) }).where(eq(mailLinks.id, a.id));
    expect((await peekMailLink('password_reset', hashMailLinkToken(mine))).status).toBe('ok');

    // The row says it works for another week; what the server wrote says one hour.
    await admin().update(mailLinks).set({ expiresAt: new Date(Date.now() + 7 * 86_400_000) }).where(eq(mailLinks.id, a.id));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    try {
      expect(await peekMailLink('password_reset', hashMailLinkToken(mine))).toEqual({ status: 'refused' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not store a request that is far too large', async () => {
    await expect(requestMailLink({ purpose: 'signup', address: 'big@example.com', mail: { name: 'x'.repeat(70_000) } })).rejects.toThrow();
    expect(await admin().select().from(mailLinks)).toEqual([]);
    const id = await requestReset();
    await expect(admin().update(mailLinks).set({ payload: 'x'.repeat(70_000) }).where(eq(mailLinks.id, id))).rejects.toMatchObject({ cause: { code: '23514' } });
  });

  it('a failed statement is reported by its code, without what it carried', async () => {
    const error = await createMailLink({
      subject: { purpose: 'staff_invite', userId: '00000000-0000-4000-8000-000000000000' }, claims: {}, token: token(), delivery: 'mail',
    }).catch((e: unknown) => e as Error & { code?: string });
    expect(error).toMatchObject({ code: '23503' });
    const everything = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect(everything).not.toContain('insert into');
    expect(everything).not.toContain('00000000-0000');
  });
});

describe('using a link', () => {
  it('works for one of many callers at the same moment', async () => {
    const raw = token();
    await createMailLink({ subject: { purpose: 'password_reset', address: 'race@example.com' }, claims: { userId: 'u' }, token: raw, delivery: 'caller' });
    const results = await Promise.all(Array.from({ length: 8 }, () => takeMailLink('password_reset', hashMailLinkToken(raw))));
    expect(results.filter((r) => r.status === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'missing')).toHaveLength(7);
    expect((await admin().select().from(mailLinks))[0]!.payload).toBeNull();
  });

  it('is refused for another purpose, after its lifetime, and once a newer link ended it', async () => {
    const [first, second] = [token(), token()];
    const link = await createMailLink({ subject: { purpose: 'password_reset', address: 'x@example.com' }, claims: { n: 1 }, token: first, delivery: 'caller' });
    expect((await peekMailLink('signup', hashMailLinkToken(first))).status).toBe('missing');
    expect((await peekMailLink('password_reset', hashMailLinkToken(first))).status).toBe('ok');
    const newer = await createMailLink({ subject: { purpose: 'password_reset', address: 'X@example.com ' }, claims: { n: 2 }, token: second, delivery: 'caller' });
    expect((await peekMailLink('password_reset', hashMailLinkToken(first))).status).toBe('missing');
    expect((await row(link.id))!.payload).toBeNull();
    await age(newer.id, 'expires_at', 1);
    expect((await takeMailLink('password_reset', hashMailLinkToken(second))).status).toBe('missing');
  });

  it('a new sign-up ends the earlier one for the address, also when both arrive at once', async () => {
    const ids = await Promise.all([1, 2, 3, 4].map((n) => requestMailLink({ purpose: 'signup', address: 'same@example.com', mail: { n } })));
    const rows = await Promise.all(ids.map(row));
    expect(rows.filter((r) => r!.endedAt === null)).toHaveLength(1);
  });
});

describe('sending the mail', () => {
  it('two processes with the same job send one mail', async () => {
    const id = await requestReset();
    const sent: string[] = [];
    const results = await Promise.all([1, 2, 3].map(() => deliverMailLink(id, { password_reset: mailing(sent) })));
    expect(results.sort()).toEqual(['nothing_to_do', 'nothing_to_do', 'sent']);
    expect(sent).toHaveLength(1);
    expect(await deliverMailLink(id, { password_reset: mailing(sent) })).toBe('nothing_to_do');
    expect(await row(id)).toMatchObject({ mailState: 'sent', mailSends: 1, mailClaim: null });
  });

  it('a process that died after sending is taken over once: a second mail, the first link ends, never a third', async () => {
    const id = await requestReset();
    const sent: string[] = [];
    const dies: MailLinkHandler = async (claim, email) => {
      const plan = await mailing(sent)(claim, email);
      if (plan.kind !== 'mail') throw new Error('expected a mail');
      await plan.send();
      return new Promise(() => undefined);
    };
    void deliverMailLink(id, { password_reset: dies });
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5000 });

    // Not while it may still be alive.
    expect(await deliverMailLink(id, { password_reset: mailing(sent) })).toBe('nothing_to_do');
    await age(id, 'mail_claimed_at', 181);
    void deliverMailLink(id, { password_reset: dies });
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5000 });
    expect((await peekMailLink('password_reset', hashMailLinkToken(sent[0]!))).status).toBe('missing');
    expect((await peekMailLink('password_reset', hashMailLinkToken(sent[1]!))).status).toBe('ok');

    await age(id, 'mail_claimed_at', 181);
    expect(await deliverMailLink(id, { password_reset: mailing(sent) })).toBe('nothing_to_do');
    expect(sent).toHaveLength(2);
    expect((await sweepMailLinks()).givenUp).toBe(1);
    // The last link may well have arrived, so it keeps working.
    expect((await peekMailLink('password_reset', hashMailLinkToken(sent[1]!))).status).toBe('ok');
  });

  it('a process that was slow, not dead, cannot settle the attempt that replaced it', async () => {
    const id = await requestReset();
    const slow = (await claimMail(id))!;
    await age(id, 'mail_claimed_at', 181);
    const next = (await claimMail(id))!;
    expect(await attachToken(slow, token(), {})).toBe(false);
    await settleMail(slow, { kind: 'sent' });
    expect(await row(id)).toMatchObject({ mailState: 'sending', mailClaim: next.claim, mailSends: 0 });
  });

  it('counts a mail that may have left, and does not count one the server refused', async () => {
    const unsure = await requestReset();
    await expect(deliverMailLink(unsure, { password_reset: mailing([], async () => { throw new Error('socket hang up'); }) })).rejects.toThrow();
    expect(await row(unsure)).toMatchObject({ mailState: 'waiting', mailSends: 1 });
    await age(unsure, 'mail_not_before', 1);
    await expect(deliverMailLink(unsure, { password_reset: mailing([], async () => { throw new Error('socket hang up'); }) })).rejects.toThrow();
    expect(await row(unsure)).toMatchObject({ mailState: 'failed', mailSends: 2 });

    const refused = await requestReset();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(deliverMailLink(refused, {
        password_reset: mailing([], async () => { throw new EmailTransportError('busy', { transport: 'smtp', smtpResponseCode: 451 }); }),
      })).rejects.toThrow();
      expect(await row(refused)).toMatchObject({ mailState: 'waiting', mailSends: 0 });
      await age(refused, 'mail_not_before', 1);
    }
    const sent: string[] = [];
    expect(await deliverMailLink(refused, { password_reset: mailing(sent) })).toBe('sent');
  });

  it('an attempt that fails before the mail leaves the request open, and its error says nothing about the person', async () => {
    const id = await requestReset('private.person@example.com');
    const error = await deliverMailLink(id, { password_reset: async () => { throw new Error('lookup of private.person@example.com failed'); } }).catch((e: Error) => e);
    expect((error as Error).message).toBe('[mail-links] password_reset mail not prepared: Error');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('private.person');
    expect(await row(id)).toMatchObject({ mailState: 'waiting', mailSends: 0 });
  });

  it('an attempt that fails after its link was made, but before the mail, does not count as a mail', async () => {
    const id = await requestReset();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(deliverMailLink(id, { password_reset: async (claim) => {
        await attachToken(claim, token(), {});
        throw new Error('lookup failed');
      } })).rejects.toThrow('not prepared');
      expect(await row(id)).toMatchObject({ mailState: 'waiting', mailSends: 0 });
      await age(id, 'mail_not_before', 1);
    }
  });

  it('a request this process cannot decrypt waits for one that can', async () => {
    const id = await requestReset();
    const { payload } = (await row(id))!;
    // As written with a key this process does not have.
    await admin().update(mailLinks).set({ payload: payload!.slice(0, -8) + 'AAAAAAAA' }).where(eq(mailLinks.id, id));
    const sent: string[] = [];
    await expect(deliverMailLink(id, { password_reset: mailing(sent) })).rejects.toThrow('did not open');
    expect(await row(id)).toMatchObject({ mailState: 'waiting', endedAt: null, mailSends: 0 });
    expect((await row(id))!.payload).not.toBeNull();
    await admin().update(mailLinks).set({ payload }).where(eq(mailLinks.id, id));
    await age(id, 'mail_not_before', 1);
    expect(await deliverMailLink(id, { password_reset: mailing(sent) })).toBe('sent');
  });

  it('the step after a mail runs once the mail service took it, and not when the send failed', async () => {
    const after = vi.fn(async () => undefined);
    const handler = (send: () => Promise<void>): MailLinkHandler => async (claim) => {
      await attachToken(claim, token(), {});
      return { kind: 'mail', send: async () => { expect(after).not.toHaveBeenCalled(); await send(); }, sent: after };
    };
    const id = await requestReset();
    await expect(deliverMailLink(id, { password_reset: handler(async () => { throw new Error('socket hang up'); }) })).rejects.toThrow();
    expect(after).not.toHaveBeenCalled();
    await age(id, 'mail_not_before', 1);
    expect(await deliverMailLink(id, { password_reset: handler(async () => undefined) })).toBe('sent');
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('a link works for its full time from the mail, a sign-up from the sign-up', async () => {
    const lifetimeLeft = async (purpose: 'portal_self_register' | 'signup') => {
      const id = await requestMailLink({ purpose, address: `${purpose}@example.com`, mail: {} });
      await age(id, 'expires_at', -60);
      await deliverMailLink(id, { [purpose]: mailing([]) });
      return Math.round(((await row(id))!.expiresAt.getTime() - Date.now()) / 60_000);
    };
    expect(await lifetimeLeft('portal_self_register')).toBe(30);
    expect(await lifetimeLeft('signup')).toBe(1);
  });

  it('of two requests for one address at the same moment one is mailed', async () => {
    const address = 'twice@example.com';
    const ids = [await requestReset(address), await requestReset(address)];
    const sent: string[] = [];
    const handler: MailLinkHandler = (claim) => withMailLinks(async () => {
      if (await mailCooldownUntil(claim, address)) return { kind: 'dropped' as const };
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      const raw = token();
      await attachToken(claim, raw, {});
      return { kind: 'mail' as const, send: async () => { sent.push(raw); } };
    });
    const results = await Promise.all(ids.map((id) => deliverMailLink(id, { password_reset: handler })));
    expect(results.sort()).toEqual(['dropped', 'sent']);
    expect(sent).toHaveLength(1);
  });

  it('a reset attempt that was taken over leaves the generation of the account alone', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, email: 'taken-over@example.com', status: 'active', withMembership: true });
    const generation = async () => (await admin().select({ n: users.passwordResetEpoch }).from(users).where(eq(users.id, user.id)))[0]!.n;
    const id = await requestReset(user.email);
    const slow = (await claimMail(id))!;
    await age(id, 'mail_claimed_at', 181);
    const next = (await claimMail(id))!;
    const mailed = await generation();
    await expect(passwordResetMail(slow, {} as never)).rejects.toThrow();
    expect(await generation()).toBe(mailed);
    expect((await passwordResetMail(next, {} as never)).kind).toBe('mail');
    expect(await generation()).toBe(mailed + 1);
  });

  it('a newer portal invitation takes over the mail an older one still owed', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const [login] = await admin().insert(portalUsers).values({ orgId: org.id, email: 'owed@example.com', authMethod: 'password', status: 'invited', browserAccess: 'granted' }).returning();
    const invite = () => createMailLink({ subject: { purpose: 'portal_invite', portalUserId: login!.id }, claims: {}, token: token(), delivery: 'mail' });
    const older = await invite();
    await settleMail(older, { kind: 'failed', failure: { kind: 'refused' } });
    const newer = await invite();
    await settleMail(newer, { kind: 'sent' });
    expect(await row(older.id)).toMatchObject({ mailState: 'failed', endedAt: null });
    expect(await claimMail(older.id)).toBeNull();
  });

  it('says so once when no mail service is configured', async () => {
    mailer.configured = false;
    const id = await requestReset();
    await expect(deliverMailLink(id, { password_reset: mailing([]) })).rejects.toThrow('no mail service');
    expect(await row(id)).toMatchObject({ mailState: 'failed', mailSends: 0 });
  });
});

describe('the pass that finds unsent mails', () => {
  it('queues a request whose job is gone, once, and leaves young and finished ones alone', async () => {
    const [lost, young, done] = [await requestReset(), await requestReset(), await requestReset()];
    await deliverMailLink(done, { password_reset: mailing([]) });
    await age(lost, 'created_at', 31);
    await age(done, 'created_at', 31);
    await getTestRedis().flushdb();

    expect((await sweepMailLinks()).queued).toBe(1);
    await sweepMailLinks();
    expect(await queuedIds()).toEqual([lost]);
    expect((await row(young))!.mailState).toBe('waiting');
  });

  it('queues again over the failed job of the same request', async () => {
    const id = await requestReset();
    await age(id, 'created_at', 31);
    await sweepMailLinks();
    const [job] = await queue.getJobs(['waiting']);
    await getTestRedis().zadd(`bull:${AUTH_EMAIL_QUEUE}:failed`, Date.now(), job!.id!);
    await getTestRedis().lrem(`bull:${AUTH_EMAIL_QUEUE}:wait`, 0, job!.id!);
    expect(await queuedIds()).toEqual([]);
    await sweepMailLinks();
    expect(await queuedIds()).toEqual([id]);
  });

  it('gives up a mail that is too old and never sends it', async () => {
    const id = await requestReset();
    await age(id, 'created_at', 3700);
    await age(id, 'mail_until', 100);
    expect(await claimMail(id)).toBeNull();
    expect(await sweepMailLinks()).toMatchObject({ givenUp: 1, queued: 0 });
    const sent: string[] = [];
    expect(await deliverMailLink(id, { password_reset: mailing(sent) })).toBe('nothing_to_do');
    expect(sent).toEqual([]);
  });

  it('deletes expired links, and keeps an invitation without what it held', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, status: 'invited' });
    const invite = await createMailLink({ subject: { purpose: 'staff_invite', userId: user.id }, claims: { a: 1 }, token: token(), delivery: 'mail' });
    await settleMail(invite, { kind: 'failed', failure: { kind: 'permanent' } });
    const reset = await createMailLink({ subject: { purpose: 'password_reset', address: 'old@example.com' }, claims: {}, token: token(), delivery: 'caller' });
    for (const { id } of [invite, reset]) await age(id, 'expires_at', 60);
    await sweepMailLinks();
    expect(await row(reset.id)).toBeUndefined();
    expect(await row(invite.id)).toMatchObject({ payload: null, tokenHash: null, mailState: 'failed' });
    await age(invite.id, 'expires_at', 31 * 86_400);
    await sweepMailLinks();
    expect(await row(invite.id)).toBeUndefined();
  });

  it('does not touch a link that still works', async () => {
    const [handedOver, mailed] = [token(), token()];
    await createMailLink({ subject: { purpose: 'password_reset', address: 'live-1@example.com' }, claims: {}, token: handedOver, delivery: 'caller' });
    const sent = await createMailLink({ subject: { purpose: 'password_reset', address: 'live-2@example.com' }, claims: {}, token: mailed, delivery: 'mail' });
    await settleMail(sent, { kind: 'sent' });
    await age(sent.id, 'created_at', 1200);
    await age(sent.id, 'mail_claimed_at', 1200);
    expect(await sweepMailLinks()).toEqual({ givenUp: 0, purged: 0, queued: 0 });
    for (const raw of [handedOver, mailed]) expect((await peekMailLink('password_reset', hashMailLinkToken(raw))).status).toBe('ok');
  });

  it('clears any number of expired and hopeless requests in one pass', async () => {
    const digest = 'a'.repeat(64);
    await admin().execute(sql`
      INSERT INTO mail_links (purpose, address_digest, expires_at, mail_until, mail_state, payload)
      SELECT 'password_reset', ${digest}, now() - interval '1 minute', now() - interval '1 minute', state, 'x'
      FROM generate_series(1, 1200), unnest(ARRAY['sent', 'waiting']) AS state`);
    expect(await sweepMailLinks()).toEqual({ givenUp: 1200, purged: 2400, queued: 0 });
    expect(await admin().select().from(mailLinks)).toEqual([]);
  });

  it('still queues what is owed when clearing up fails, and reports the failure', async () => {
    const [owed, expired] = [await requestReset(), await requestReset()];
    await deliverMailLink(expired, { password_reset: mailing([]) });
    await age(owed, 'created_at', 31);
    for (const column of ['expires_at', 'mail_claimed_at'] as const) await age(expired, column, 400);
    const repair = await breakTable('mail_links', 'DELETE');
    try {
      expect(await sweepMailLinks()).toMatchObject({ queued: 1, purged: 0 });
      expect(captured.errors.map((e) => e.message)).toEqual([expect.stringContaining('P0001')]);
    } finally {
      await repair();
    }
  });

  it('leaves everything for the next pass while Redis does not answer', async () => {
    const id = await requestReset();
    await age(id, 'created_at', 31);
    await getTestRedis().call('CLIENT', 'PAUSE', '4000', 'WRITE');
    expect((await sweepMailLinks()).queued).toBe(0);
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    expect((await row(id))!.mailState).toBe('waiting');
  }, 20_000);
});
