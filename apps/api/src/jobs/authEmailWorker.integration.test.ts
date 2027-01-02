/**
 * Real-Postgres integration coverage for the auth-email worker (SR2-22).
 *
 * THE dangerous failure mode this file exists to catch: the worker runs OUTSIDE
 * any request, so it has no ambient DB context. `users` is FORCE-RLS. A
 * contextless read/UPDATE is filtered to 0 rows — which the eligibility logic
 * reads as "no such user", so the worker would send NOTHING and silently break
 * password reset for EVERYONE. A mocked-DB unit test cannot see this: it stubs
 * the query builder, so an RLS 0-row result is indistinguishable from a real
 * miss. Only a real Postgres with forced RLS proves the worker's
 * `withSystemDbAccessContext` wrap actually lets it FIND the seeded user and
 * advance the generation.
 *
 * Only the email BOUNDARY is mocked (no SMTP in CI). DB + Redis are real.
 *
 * Run (private containers, sized tmpfs — the shared :5433 rig is contaminated):
 *   docker run -d --name breeze-pg-task5 -e POSTGRES_USER=breeze_test \
 *     -e POSTGRES_PASSWORD=breeze_test -e POSTGRES_DB=breeze_test -p 55432:5432 \
 *     --tmpfs /var/lib/postgresql/data:rw,size=512m postgres:16-alpine
 *   docker run -d --name breeze-redis-task5 -p 56380:6379 valkey/valkey:9-alpine
 *   export PATH="$HOME/.nvm/versions/node/v22.20.0/bin:$PATH"
 *   cd apps/api && \
 *   DATABASE_URL=postgresql://breeze_test:breeze_test@localhost:55432/breeze_test \
 *   DATABASE_URL_APP=postgresql://breeze_app:breeze_test@localhost:55432/breeze_test \
 *   REDIS_URL=redis://localhost:56380 \
 *   pnpm vitest run --config vitest.integration.config.ts \
 *     src/jobs/authEmailWorker.integration.test.ts
 */
import '../__tests__/integration/setup';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';

const sentPasswordResets: Array<{ to: string; resetUrl: string }> = [];
vi.mock('../services/email', () => ({
  getEmailService: () => ({
    sendPasswordReset: async (params: { to: string; resetUrl: string }) => {
      sentPasswordResets.push(params);
    },
  }),
}));

import { handleAuthEmailJob } from './authEmailWorker';
import { users } from '../db/schema';
import { createPartner, createUser } from '../__tests__/integration/db-utils';
import { getTestDb, getTestRedis } from '../__tests__/integration/setup';
import { mailLinks } from '../db/schema';
import { peekMailLink } from '../services/mailLinks';

const storedLinks = () => getTestDb().select().from(mailLinks).orderBy(mailLinks.createdAt);

async function readEpoch(userId: string): Promise<number> {
  const [row] = await getTestDb()
    .select({ passwordResetEpoch: users.passwordResetEpoch })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new Error(`user ${userId} not found`);
  return row.passwordResetEpoch;
}

describe('authEmailWorker — password reset, real Postgres (SR2-22)', () => {
  beforeEach(() => {
    sentPasswordResets.length = 0;
  });

  it('FINDS the seeded user despite running outside a request: advances the generation, writes the reset envelope, sends mail', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `eligible-${Date.now()}@example.com`;
    const user = await createUser({ partnerId: partner.id, status: 'active', email });

    const epochBefore = await readEpoch(user.id);

    await handleAuthEmailJob({ kind: 'password-reset', email });

    // 1. The worker FOUND the user under system context and advanced the
    //    generation. If the context were wrong, advanceUserEpochs would have
    //    thrown "user not found" (0 rows) and nothing below would hold.
    const epochAfter = await readEpoch(user.id);
    expect(epochAfter).toBe(epochBefore + 1);

    // 2. Exactly one link was stored, bound to the advanced generation + the
    //    exact normalized address, for one hour.
    const links = await storedLinks();
    expect(links).toHaveLength(1);
    expect(await peekMailLink('password_reset', links[0]!.tokenHash!)).toMatchObject({
      status: 'ok',
      claims: { userId: user.id, passwordResetEpoch: epochAfter, email },
    });
    const lifetime = links[0]!.expiresAt.getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(3_500_000);
    expect(lifetime).toBeLessThanOrEqual(3_600_000);

    // 3. The row names neither the account nor the address, and nothing went to Redis.
    const readable = JSON.stringify(links[0]);
    for (const secret of [email, user.id, createHash('sha256').update(email).digest('hex')]) expect(readable).not.toContain(secret);
    expect(await getTestRedis().keys('reset*')).toEqual([]);

    // 4. Mail was sent to the address on the account.
    expect(sentPasswordResets).toHaveLength(1);
    expect(sentPasswordResets[0]!.to).toBe(email);
  });

  it('re-requesting supersedes the prior generation (SR2-08): the old envelope no longer matches the live epoch', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `superseded-${Date.now()}@example.com`;
    const user = await createUser({ partnerId: partner.id, status: 'active', email });

    await handleAuthEmailJob({ kind: 'password-reset', email });
    const firstEpoch = await readEpoch(user.id);

    // Inside the cooldown a second request sends nothing and changes nothing:
    // the link of the first one still works.
    await handleAuthEmailJob({ kind: 'password-reset', email });
    expect(sentPasswordResets).toHaveLength(1);
    expect(await readEpoch(user.id)).toBe(firstEpoch);
    const [first] = await storedLinks();
    expect((await peekMailLink('password_reset', first!.tokenHash!)).status).toBe('ok');

    await getTestDb().update(mailLinks).set({ mailClaimedAt: new Date(Date.now() - 301_000) });
    await handleAuthEmailJob({ kind: 'password-reset', email });
    expect(sentPasswordResets).toHaveLength(2);
    expect(await readEpoch(user.id)).toBe(firstEpoch + 1);
    expect((await peekMailLink('password_reset', first!.tokenHash!)).status).toBe('missing');
  });

  it('repeated requests inside the cooldown do not lengthen it', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `patient-${Date.now()}@example.com`;
    await createUser({ partnerId: partner.id, status: 'active', email });
    await handleAuthEmailJob({ kind: 'password-reset', email });
    await getTestDb().update(mailLinks).set({ mailClaimedAt: new Date(Date.now() - 240_000) });
    await handleAuthEmailJob({ kind: 'password-reset', email });
    await getTestDb().update(mailLinks).set({ mailClaimedAt: new Date(Date.now() - 301_000) });
    await handleAuthEmailJob({ kind: 'password-reset', email });
    expect(sentPasswordResets).toHaveLength(2);
  });

  it('requests at the same moment send one mail', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `burst-${Date.now()}@example.com`;
    await createUser({ partnerId: partner.id, status: 'active', email });
    await Promise.all(Array.from({ length: 6 }, () => handleAuthEmailJob({ kind: 'password-reset', email })));
    expect(sentPasswordResets).toHaveLength(1);
  });

  it('leaves rows of the same form whether or not the address has an account', async () => {
    const [active, suspended] = [await createPartner({ status: 'active' }), await createPartner({ status: 'suspended' })];
    const form = async (email: string) => {
      await handleAuthEmailJob({ kind: 'password-reset', email });
      await handleAuthEmailJob({ kind: 'password-reset', email });
      const rows = await storedLinks();
      await getTestDb().delete(mailLinks);
      return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
        key,
        value instanceof Date ? 'date' : key === 'payload' ? String(value).length : /^[0-9a-f-]{36,64}$/.test(String(value)) ? 'opaque' : value,
      ])));
    };
    await createUser({ partnerId: active.id, status: 'active', email: 'known-a@example.com' });
    await createUser({ partnerId: suspended.id, status: 'active', email: 'known-s@example.com' });
    const known = await form('known-a@example.com');
    expect(known).toHaveLength(1);
    expect(await form('unknown@example.com')).toEqual(known);
    expect(await form('known-s@example.com')).toEqual(known);
    expect(sentPasswordResets).toHaveLength(1);
  });

  it('an UNKNOWN address: no generation advance for anyone, no envelope, no mail — and no throw', async () => {
    // Seed a real user so we can prove their generation is untouched.
    const partner = await createPartner({ status: 'active' });
    const user = await createUser({ partnerId: partner.id, status: 'active', email: `bystander-${Date.now()}@example.com` });
    const epochBefore = await readEpoch(user.id);

    await expect(
      handleAuthEmailJob({ kind: 'password-reset', email: `nobody-${Date.now()}@nowhere.test` }),
    ).resolves.toBeUndefined();

    expect(await readEpoch(user.id)).toBe(epochBefore);
    expect(sentPasswordResets).toHaveLength(0);
  });

  it('an INELIGIBLE known user (suspended partner): no envelope, no mail', async () => {
    const partner = await createPartner({ status: 'suspended' });
    const email = `suspended-${Date.now()}@example.com`;
    const user = await createUser({ partnerId: partner.id, status: 'active', email });
    const epochBefore = await readEpoch(user.id);

    await handleAuthEmailJob({ kind: 'password-reset', email });

    // Known user, but tenant is inactive — the worker FOUND them (it resolved
    // the partner status), issued no artifact, and sent nothing.
    expect(await readEpoch(user.id)).toBe(epochBefore);
    expect(sentPasswordResets).toHaveLength(0);
  });
});
