/**
 * Sign-ups for one address on real Postgres: only the newest can be confirmed,
 * its mail waits out the cooldown, and one that was replaced never sends.
 *
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/pendingRegistrationSupersede.integration.test.ts
 */
import './setup';

const sent = vi.hoisted(() => [] as Array<{ kind: string; to: string; verificationUrl?: string }>);
vi.mock('../../services/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/email')>()),
  getEmailService: () => ({
    sendVerificationEmail: async (m: { to: string; verificationUrl: string }) => { sent.push({ kind: 'link', ...m }); },
    sendSignupAttemptOnExistingAccount: async (m: { to: string }) => { sent.push({ kind: 'notice', ...m }); },
  }),
}));

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mailLinks } from '../../db/schema';
import { handleAuthEmailJob } from '../../jobs/authEmailWorker';
import { sweepMailLinks } from '../../services/mailLinks/sweep';
import { createPendingRegistration, peekPendingRegistration } from '../../services/pendingRegistration';
import { createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const EMAIL = 'supersede@example.com';
const record = (passwordHash: string, email = EMAIL) => ({
  email, companyName: 'Acme', name: 'Admin', passwordHash, acceptTerms: true, termsVersion: 'v1', hostedExpectation: true,
});
const run = (id: string) => handleAuthEmailJob({ kind: 'mail-link', id });
const hashIn = (mail: { verificationUrl?: string }) =>
  createHash('sha256').update(new URL(mail.verificationUrl!).searchParams.get('token')!).digest('hex');
const minutesLater = (n: number) => getTestDb().execute(sql`
  UPDATE mail_links SET mail_claimed_at = mail_claimed_at - make_interval(mins => ${n}), mail_not_before = mail_not_before - make_interval(mins => ${n})`);

beforeEach(() => { sent.length = 0; });

describe('sign-ups for the same address', () => {
  it('a newer one ends the link of the older one', async () => {
    await run(await createPendingRegistration(record('first')));
    const first = hashIn(sent[0]!);
    expect((await peekPendingRegistration(first))?.passwordHash).toBe('first');

    const second = await createPendingRegistration(record('second'));
    expect(await peekPendingRegistration(first)).toBeNull();
    // Its mail waits for the cooldown and then goes out.
    await run(second);
    expect(sent).toHaveLength(1);
    await minutesLater(5);
    expect((await sweepMailLinks()).queued).toBe(1);
    await run(second);
    expect(sent).toHaveLength(2);
    expect((await peekPendingRegistration(hashIn(sent[1]!)))?.passwordHash).toBe('second');
  });

  it('one that was replaced while its mail waited never sends', async () => {
    await run(await createPendingRegistration(record('first')));
    const second = await createPendingRegistration(record('second'));
    await run(second);
    const third = await createPendingRegistration(record('third'));
    await minutesLater(5);
    await run(second);
    await run(third);
    expect(sent).toHaveLength(2);
    expect((await peekPendingRegistration(hashIn(sent[1]!)))?.passwordHash).toBe('third');
  });

  it('several at the same moment leave one that can be confirmed, and one mail', async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, (_, i) => createPendingRegistration(record(`racer-${i}`))));
    await Promise.all(ids.map(run));
    expect(sent).toHaveLength(1);
    expect(await peekPendingRegistration(hashIn(sent[0]!))).not.toBeNull();
  });

  it('leave the same row whether or not the address has an account', async () => {
    const partner = await createPartner();
    await createUser({ partnerId: partner.id, email: 'taken@example.com', withMembership: true });
    await run(await createPendingRegistration(record('hash', 'taken@example.com')));
    await run(await createPendingRegistration(record('hash', 'empty@example.com')));
    expect(sent.map((m) => m.kind)).toEqual(['notice', 'link']);
    const [taken, free] = await getTestDb().select().from(mailLinks).orderBy(mailLinks.createdAt);
    const form = (row: typeof taken) => ({ ...row, id: 0, addressDigest: 0, tokenHash: row!.tokenHash?.length, payload: row!.payload?.length, expiresAt: 0, mailUntil: 0, createdAt: 0, mailClaimedAt: 0 });
    expect(form(taken)).toEqual(form(free));
  });

  it('stop being available an hour after the sign-up, however late the mail was', async () => {
    const id = await createPendingRegistration(record('late'));
    await getTestDb().execute(sql`UPDATE mail_links SET expires_at = now() + interval '10 minutes', mail_until = now() + interval '10 minutes'`);
    await run(id);
    const [row] = await getTestDb().select().from(mailLinks);
    expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(600_000);
  });
});
