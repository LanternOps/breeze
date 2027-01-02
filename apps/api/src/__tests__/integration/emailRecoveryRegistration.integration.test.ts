/**
 * PR4 Task 11 — Real-DB atomicity + single-winner concurrency proofs for the
 * whole email-recovery / email-first-registration / async-forgot-password /
 * login-lockout epic (SR2-17 / SR2-21 / SR2-22 / SR2-23).
 *
 * These properties are un-provable against a mock: they are about what a REAL
 * Postgres transaction commits or rolls back as one unit, what a UNIQUE index
 * arbitrates under a genuine race, and what an out-of-request worker can see
 * through FORCE-RLS. Everything here runs against real Postgres + real Redis.
 *
 * PRIVATE DB (the shared :5433 rig is routinely contaminated by other worktrees
 * and its docker-compose.test.yml ships an UNSIZED tmpfs that fabricates 53100 /
 * spurious deadlocks). Stand up private containers with a SIZED tmpfs:
 *
 *   export PATH="$HOME/.nvm/versions/node/v22.20.0/bin:$PATH"
 *   docker rm -f pr4-pg pr4-redis 2>/dev/null || true
 *   docker run -d --name pr4-pg -e POSTGRES_USER=breeze -e POSTGRES_PASSWORD=breeze \
 *     -e POSTGRES_DB=breeze_test -p 5455:5432 \
 *     --tmpfs /var/lib/postgresql/data:rw,size=2g postgres:16-alpine
 *   docker run -d --name pr4-redis -p 6399:6379 valkey/valkey:9-alpine
 *   until docker exec pr4-pg pg_isready -U breeze >/dev/null 2>&1; do sleep 1; done
 *
 *   cd apps/api && \
 *   DATABASE_URL=postgresql://breeze:breeze@localhost:5455/breeze_test \
 *   DATABASE_URL_APP=postgresql://breeze_app:breeze_test@localhost:5455/breeze_test \
 *   BREEZE_APP_DB_PASSWORD=breeze_test REDIS_URL=redis://localhost:6399 NODE_ENV=test \
 *   pnpm vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/emailRecoveryRegistration.integration.test.ts
 *
 * The integration harness (globalSetup.ts) runs autoMigrate() — which creates
 * the unprivileged `breeze_app` RLS role — off DATABASE_URL/DATABASE_URL_APP.
 */
import './setup';

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'crypto';

import { withSystemDbAccessContext } from '../../db';
import {
  users,
  emailVerificationTokens,
  refreshTokenFamilies,
  partners,
  organizations,
  sites,
  mailLinks,
} from '../../db/schema';
import { consumeVerificationToken, generateVerificationToken } from '../../services/emailVerification';
import { requestPendingEmailChange } from '../../services/pendingEmail';
import { hashPassword } from '../../services/password';
import { mintRefreshTokenFamily } from '../../services/refreshTokenFamily';
import { attachToken, claimMail, peekMailLink } from '../../services/mailLinks/store';
import { sweepMailLinks } from '../../services/mailLinks/sweep';
import { createPendingRegistration } from '../../services/pendingRegistration';
import { Worker, type Job } from 'bullmq';
import { handleAuthEmailJob } from '../../jobs/authEmailWorker';
import { AUTH_EMAIL_QUEUE, type AuthEmailJob } from '../../services/authEmailQueue';
import { getBullMQConnection } from '../../services/redis';
import { reserveAccountAttempt } from '../../services/rate-limit';
import { bootstrapAuthBinding, createPartner, createUser } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

// routes/auth/schemas.ts reads these once, when it is first imported, and the
// mail worker imported above reaches it: so they are set before any import.
vi.hoisted(() => {
  process.env.ENABLE_REGISTRATION = 'true';
  process.env.ENABLE_2FA = 'true';
});

// Only the email BOUNDARY is stubbed (no SMTP in CI); DB + Redis are real. The
// real module's other exports are preserved via importOriginal so nothing in
// the wider route graph loses a named export.
const mailBox = vi.hoisted(() => ({
  verifications: [] as Array<{ to: string; verificationUrl: string }>,
  failNextVerification: false,
}));
vi.mock('../../services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/email')>();
  return {
    ...actual,
    getEmailService: () => ({
      sendPasswordReset: async () => {},
      sendVerificationEmail: async (params: { to: string; verificationUrl: string }) => {
        if (mailBox.failNextVerification) {
          mailBox.failNextVerification = false;
          throw new Error('mail transport unavailable');
        }
        mailBox.verifications.push({ to: params.to, verificationUrl: params.verificationUrl });
      },
      sendSignupAttemptOnExistingAccount: async () => {},
      sendEmailChanged: async () => {},
      sendAccountLocked: async () => {},
    }),
  };
});

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// requestPendingEmailChange runs in the CALLER's request context in production
// (PATCH /users/me establishes it). These suites drive the initiation under a
// system context to write the pending state past FORCE-RLS — a contextless call
// is silently filtered to 0 rows.
function initiate(userId: string, partnerId: string, newEmail: string) {
  return withSystemDbAccessContext(() =>
    requestPendingEmailChange({ userId, partnerId, newEmail }),
  );
}

async function readUser(userId: string) {
  const [row] = await getTestDb()
    .select({
      email: users.email,
      pendingEmail: users.pendingEmail,
      pendingEmailRequestedAt: users.pendingEmailRequestedAt,
      emailEpoch: users.emailEpoch,
      authEpoch: users.authEpoch,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new Error(`user ${userId} not found`);
  return row;
}

async function tokenFor(userId: string) {
  const [row] = await getTestDb()
    .select({
      consumedAt: emailVerificationTokens.consumedAt,
      purpose: emailVerificationTokens.purpose,
      email: emailVerificationTokens.email,
      emailEpoch: emailVerificationTokens.emailEpoch,
    })
    .from(emailVerificationTokens)
    .where(eq(emailVerificationTokens.userId, userId))
    .limit(1);
  return row;
}

async function familyRow(familyId: string) {
  const [row] = await getTestDb()
    .select({ revokedAt: refreshTokenFamilies.revokedAt, reason: refreshTokenFamilies.revokedReason })
    .from(refreshTokenFamilies)
    .where(eq(refreshTokenFamilies.familyId, familyId))
    .limit(1);
  return row;
}

async function resetEpoch(userId: string): Promise<number> {
  const [row] = await getTestDb()
    .select({ passwordResetEpoch: users.passwordResetEpoch })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new Error(`user ${userId} not found`);
  return row.passwordResetEpoch;
}

describe('SR2-17 pending email — real Postgres', () => {
  it('initiation writes pending_email and advances email_epoch, and users.email is UNCHANGED', async () => {
    const partner = await createPartner();
    const oldEmail = `pe-old-${uniq()}@example.com`;
    const user = await createUser({ partnerId: partner.id, email: oldEmail, withMembership: true });

    const before = await readUser(user.id);
    const newEmail = `pe-new-${uniq()}@example.com`;
    await initiate(user.id, partner.id, newEmail);

    const after = await readUser(user.id);
    // pending recorded; email_epoch advanced by exactly one at initiation.
    expect(after.pendingEmail).toBe(newEmail);
    expect(after.emailEpoch).toBe(before.emailEpoch + 1);
    // The VERIFIED address is authoritative until the commit — it has NOT moved,
    // and auth_epoch has NOT advanced (the user keeps their live session to go
    // click the link).
    expect(after.email).toBe(oldEmail);
    expect(after.authEpoch).toBe(before.authEpoch);

    // The minted token proves the PENDING address at the NEW generation.
    const tok = await tokenFor(user.id);
    expect(tok?.purpose).toBe('email_change');
    expect(tok?.email).toBe(newEmail);
    expect(tok?.emailEpoch).toBe(after.emailEpoch);
  });

  it('commit swaps the address, clears pending, advances auth_epoch + email_epoch, and revokes every family — atomically', async () => {
    const partner = await createPartner();
    const oldEmail = `cm-old-${uniq()}@example.com`;
    const user = await createUser({ partnerId: partner.id, email: oldEmail, withMembership: true });

    // TWO families — prove "revokes EVERY family", not just one.
    const famA = await mintRefreshTokenFamily(user.id);
    const famB = await mintRefreshTokenFamily(user.id);
    const before = await readUser(user.id);

    const newEmail = `cm-new-${uniq()}@example.com`;
    const { rawToken } = await initiate(user.id, partner.id, newEmail);

    const result = await consumeVerificationToken(rawToken);
    expect(result).toMatchObject({
      ok: true,
      purpose: 'email_change',
      email: newEmail,
      previousEmail: oldEmail,
    });

    const after = await readUser(user.id);
    expect(after.email).toBe(newEmail);
    expect(after.pendingEmail).toBeNull();
    expect(after.pendingEmailRequestedAt).toBeNull();
    expect(after.emailVerifiedAt).not.toBeNull();
    // email advanced twice (request + commit); auth once (the deferred sign-out).
    expect(after.emailEpoch).toBe(before.emailEpoch + 2);
    expect(after.authEpoch).toBe(before.authEpoch + 1);

    for (const fam of [famA, famB]) {
      const row = await familyRow(fam);
      expect(row?.revokedAt).not.toBeNull();
      expect(row?.reason).toBe('email-change-committed');
    }

    expect((await tokenFor(user.id))?.consumedAt).not.toBeNull();
  });

  it('a commit that throws mid-transaction leaves NOTHING applied (no swap, no epoch bump, no revoked family)', async () => {
    const partner = await createPartner();
    // A DETERMINISTIC mid-transaction failure: a second account already OWNS the
    // target address, so the swap UPDATE raises 23505 (users_email_unique) and
    // the whole db.transaction — token claim + swap + epoch advance + family
    // revoke — rolls back as one unit.
    const taken = `taken-${uniq()}@example.com`;
    await createUser({ partnerId: partner.id, email: taken, withMembership: true });

    const oldEmail = `mover-${uniq()}@example.com`;
    const mover = await createUser({ partnerId: partner.id, email: oldEmail, withMembership: true });
    const fam = await mintRefreshTokenFamily(mover.id);

    const { rawToken } = await initiate(mover.id, partner.id, taken);
    const before = await readUser(mover.id);

    const result = await consumeVerificationToken(rawToken);
    expect(result).toEqual({ ok: false, error: 'email_taken' });

    // NOTHING applied: address not swapped, pending not cleared, no epoch bump at
    // commit, no sign-out, token NOT consumed, family NOT revoked.
    const after = await readUser(mover.id);
    expect(after.email).toBe(oldEmail);
    expect(after.pendingEmail).toBe(taken);
    expect(after.emailEpoch).toBe(before.emailEpoch);
    expect(after.authEpoch).toBe(before.authEpoch);
    expect((await tokenFor(mover.id))?.consumedAt).toBeNull();
    expect((await familyRow(fam))?.revokedAt).toBeNull();
  });

  it('CONCURRENCY: two users with the SAME pending_email — exactly one commit wins; the loser gets email_taken and its token is NOT left consumed', async () => {
    const partner = await createPartner();
    const shared = `shared-${uniq()}@example.com`;
    const aOld = `race-a-${uniq()}@example.com`;
    const bOld = `race-b-${uniq()}@example.com`;
    const a = await createUser({ partnerId: partner.id, email: aOld, withMembership: true });
    const b = await createUser({ partnerId: partner.id, email: bOld, withMembership: true });

    const ra = await initiate(a.id, partner.id, shared);
    const rb = await initiate(b.id, partner.id, shared);

    // Actually RACE: fire both commits without awaiting the first. users_email_unique
    // is the single arbiter — exactly one INSERT of `shared` survives.
    const [resA, resB] = await Promise.all([
      consumeVerificationToken(ra.rawToken),
      consumeVerificationToken(rb.rawToken),
    ]);

    const results = [resA, resB];
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toEqual({ ok: false, error: 'email_taken' });

    // Ground-truth by DB: exactly one of the two accounts now holds `shared`.
    const holders = await getTestDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, shared));
    expect(holders).toHaveLength(1);

    // THE Task-8 savepoint question, settled against real Postgres: the loser's
    // token-claim UPDATE ran INSIDE the same transaction as the swap, so the
    // 23505 rolled BOTH back together. Its token must still be unconsumed —
    // if postgres.js had committed the claim while only the swap rolled back,
    // this would be non-null and Task 8 would be wrong.
    const loserId = holders[0]!.id === a.id ? b.id : a.id;
    const loser = await readUser(loserId);
    expect(loser.email).toBe(loserId === a.id ? aOld : bOld); // email NOT moved
    expect(loser.pendingEmail).toBe(shared); // pending NOT cleared
    expect((await tokenFor(loserId))?.consumedAt).toBeNull(); // token NOT consumed
  });

  it('CONCURRENCY: two clicks on the same email_change token — exactly one wins', async () => {
    const partner = await createPartner();
    const user = await createUser({
      partnerId: partner.id,
      email: `dbl-${uniq()}@example.com`,
      withMembership: true,
    });
    const newEmail = `dbl-new-${uniq()}@example.com`;
    const { rawToken } = await initiate(user.id, partner.id, newEmail);

    // Same raw token, fired twice concurrently — the single-claim guard
    // (consumed_at IS NULL) + FOR UPDATE serialize them to one winner.
    const [r1, r2] = await Promise.all([
      consumeVerificationToken(rawToken),
      consumeVerificationToken(rawToken),
    ]);

    const results = [r1, r2];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
    expect((await readUser(user.id)).email).toBe(newEmail);
  });

  it('a stale link issued for the OLD address cannot verify the NEW one (email_epoch moved)', async () => {
    const partner = await createPartner();
    const oldEmail = `stale-old-${uniq()}@example.com`;
    const user = await createUser({ partnerId: partner.id, email: oldEmail, withMembership: true });

    // A signup-style verification token issued for the OLD address at the live
    // generation, BEFORE any change.
    const staleRaw = await generateVerificationToken({
      partnerId: partner.id,
      userId: user.id,
      email: oldEmail,
      purpose: 'signup',
    });

    // Commit an email change old -> new. This advances email_epoch and moves the
    // authoritative address.
    const newEmail = `stale-new-${uniq()}@example.com`;
    const { rawToken } = await initiate(user.id, partner.id, newEmail);
    // initiate() supersedes open tokens (incl. the stale signup token). Consume
    // the change token to actually MOVE the address + advance the epoch.
    expect((await consumeVerificationToken(rawToken)).ok).toBe(true);
    expect((await readUser(user.id)).email).toBe(newEmail);

    // The stale OLD-address link cannot now verify the NEW address: its email +
    // epoch no longer match the live row. Fails closed; the address is NOT
    // resurrected and email_verified stays on the new address.
    const staleResult = await consumeVerificationToken(staleRaw);
    expect(staleResult.ok).toBe(false);
    if (!staleResult.ok) {
      expect(['address_changed', 'superseded']).toContain(staleResult.error);
    }
    expect((await readUser(user.id)).email).toBe(newEmail);
  });

  it('after commit, /auth/login with the OLD address fails and with the NEW address succeeds', async () => {
    const partner = await createPartner();
    const oldEmail = `login-old-${uniq()}@example.com`;
    const password = 'Sup3rSecure!Passw0rd';
    const user = await createUser({
      partnerId: partner.id,
      email: oldEmail,
      password,
      status: 'active',
      withMembership: true,
    });

    const newEmail = `login-new-${uniq()}@example.com`;
    const { rawToken } = await initiate(user.id, partner.id, newEmail);
    expect((await consumeVerificationToken(rawToken)).ok).toBe(true);

    // OLD address is no longer an account -> generic 401.
    const oldRes = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: oldEmail, password }),
    });
    expect(oldRes.status).toBe(401);

    // NEW address is the live account -> success with tokens. Login mints a
    // session, so it now requires a durable session-binding cookie.
    const binding = await bootstrapAuthBinding();
    const newRes = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: binding.cookie },
      body: JSON.stringify({ email: newEmail, password }),
    });
    expect(newRes.status).toBe(200);
    const body = await newRes.json();
    expect(body.tokens?.accessToken).toBeTruthy();
    expect(body.user?.email).toBe(newEmail);
  });

  it('a pending (unverified) address does NOT authenticate: users.email lookup returns no row for it', async () => {
    const partner = await createPartner();
    const oldEmail = `unv-old-${uniq()}@example.com`;
    const password = 'Sup3rSecure!Passw0rd';
    const user = await createUser({
      partnerId: partner.id,
      email: oldEmail,
      password,
      status: 'active',
      withMembership: true,
    });

    const pendingAddr = `unv-pending-${uniq()}@example.com`;
    await initiate(user.id, partner.id, pendingAddr);

    // The pending (unverified) address is NOT in users.email — every auth path
    // keys on users.email, so nothing can resolve this account by it.
    const byPending = await getTestDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, pendingAddr));
    expect(byPending).toHaveLength(0);
    // The live verified address is unchanged.
    expect((await readUser(user.id)).email).toBe(oldEmail);

    // And login with the pending address is a generic 401.
    const res = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: pendingAddr, password }),
    });
    expect(res.status).toBe(401);
  });
});

describe('SR2-21 pending registration — real Postgres + real Redis', () => {
  // Deterministic step-1 attribution baked into the parked record.
  const STEP1_IP = '203.0.113.7';
  const STEP1_UA = 'integration-signup/1.0';
  const CLICK_UA = 'mail-scanner/9.9 (link-prefetch)';

  // Step 2 confirms the password chosen at step 1, so the parked record holds
  // a real hash of it and every click sends it.
  const SIGNUP_PASSWORD = 'Sup3rSecure!Passw0rd';
  let signupHash: Promise<string> | undefined;

  async function park(companyName: string, email: string, signupIntent?: { intent: 'cloud' | 'wisp'; offer?: string }) {
    signupHash ??= hashPassword(SIGNUP_PASSWORD);
    const id = await createPendingRegistration({
      ...(signupIntent ? { signupIntent } : {}),
      email,
      companyName,
      name: 'New Admin',
      passwordHash: await signupHash,
      acceptTerms: true,
      termsVersion: 'v1',
      hostedExpectation: true,
      signupIp: STEP1_IP,
      signupUserAgent: STEP1_UA,
    });
    // The link, as the worker stores it when it sends the mail.
    const rawToken = randomBytes(32).toString('base64url');
    expect(await attachToken((await claimMail(id))!, rawToken, {})).toBe(true);
    return { rawToken };
  }

  // /auth/verify-email mints the auto-login session on success, so it now
  // requires a durable session-binding cookie. Each call bootstraps its OWN
  // binding by default: beginAuthIssuance takes a per-transition row lock, so
  // two genuinely concurrent clicks sharing the SAME binding would serialize
  // on that lock and the loser would see 409 "Authentication temporarily
  // unavailable" instead of the reconciliation behaviour under test — two
  // distinct bindings model the real-world equivalent (two separate clicks,
  // e.g. a user and a mail-scanner prefetch) without that unrelated
  // contention.
  async function verify(token: string, userAgent = CLICK_UA) {
    const binding = await bootstrapAuthBinding();
    return app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': userAgent, cookie: binding.cookie },
      body: JSON.stringify({ token, password: SIGNUP_PASSWORD }),
    });
  }

  // Per-test SCOPED counters — never global COUNT(*) (which false-reds under any
  // cross-test contamination). Task-9's step-1 assertion used global counts;
  // these are pinned to this test's own markers.
  async function countUsersByEmail(email: string): Promise<number> {
    const [r] = await getTestDb().execute(
      sql`SELECT COUNT(*)::int AS n FROM users WHERE email = ${email}`,
    );
    return (r as { n: number }).n;
  }
  async function countPartnersByName(name: string): Promise<number> {
    const [r] = await getTestDb().execute(
      sql`SELECT COUNT(*)::int AS n FROM partners WHERE name = ${name}`,
    );
    return (r as { n: number }).n;
  }
  async function countOrgsForPartnerName(name: string): Promise<number> {
    const [r] = await getTestDb().execute(sql`
      SELECT COUNT(*)::int AS n FROM organizations
      WHERE partner_id IN (SELECT id FROM partners WHERE name = ${name})
    `);
    return (r as { n: number }).n;
  }
  async function countSitesForPartnerName(name: string): Promise<number> {
    const [r] = await getTestDb().execute(sql`
      SELECT COUNT(*)::int AS n FROM sites
      WHERE org_id IN (
        SELECT o.id FROM organizations o
        JOIN partners p ON p.id = o.partner_id
        WHERE p.name = ${name}
      )
    `);
    return (r as { n: number }).n;
  }

  it('step 1 creates NO rows in users, partners, organizations or sites', async () => {
    const marker = uniq();
    const companyName = `Step1Co-${marker}`;
    const email = `step1-${marker}@example.com`;

    const res = await app.request('/auth/register-partner', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'integration-test/1.0' },
      body: JSON.stringify({
        companyName,
        email,
        password: 'Sup3rSecure!Passw0rd',
        name: 'New Admin',
        acceptTerms: true,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      message: 'If registration can proceed, you will receive next steps shortly.',
    });

    // SCOPED to this test's markers — nothing was created.
    expect(await countUsersByEmail(email)).toBe(0);
    expect(await countPartnersByName(companyName)).toBe(0);
    expect(await countOrgsForPartnerName(companyName)).toBe(0);
    expect(await countSitesForPartnerName(companyName)).toBe(0);
  });

  it('step 2 creates the tenant and stamps partners.signup_ip / user_agent with the STEP-1 values, not the click values', async () => {
    const marker = uniq();
    const companyName = `Step2Co-${marker}`;
    const email = `step2-${marker}@example.com`;

    const { rawToken } = await park(companyName, email);
    const res = await verify(rawToken); // click carries CLICK_UA
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verified).toBe(true);
    expect(body.partner?.id).toBeTruthy();

    // The tenant now exists (scoped) and the abuse attribution is the STEP-1
    // request's IP/UA — never the verification click's (a mail scanner).
    expect(await countPartnersByName(companyName)).toBe(1);
    const [row] = await getTestDb().execute(sql`
      SELECT signup_ip, signup_user_agent FROM partners WHERE id = ${body.partner.id}
    `);
    expect((row as { signup_ip: string }).signup_ip).toBe(STEP1_IP);
    expect((row as { signup_user_agent: string }).signup_user_agent).toBe(STEP1_UA);
    expect((row as { signup_user_agent: string }).signup_user_agent).not.toBe(CLICK_UA);
  });

  it('step 2 stores the parked signup intent in partners.purchase_selection', async () => {
    const marker = uniq();
    const companyName = `IntentCo-${marker}`;
    const email = `intent-${marker}@example.com`;

    const { rawToken } = await park(companyName, email, { intent: 'wisp', offer: 'founding' });
    const res = await verify(rawToken);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verified).toBe(true);

    const [row] = await getTestDb().select({ purchaseSelection: partners.purchaseSelection })
      .from(partners).where(eq(partners.id, body.partner.id));
    expect(row!.purchaseSelection).toEqual({ intent: 'wisp', offer: 'founding' });
  });

  it('CONCURRENCY: two clicks on the same pending-registration token — exactly one partner is created', async () => {
    const marker = uniq();
    const companyName = `RaceRegCo-${marker}`;
    const email = `racereg-${marker}@example.com`;
    const { rawToken } = await park(companyName, email);

    // Actually RACE the two clicks. One request creates the tenant; the loser
    // reconciles to that committed account so a mail-client double navigation
    // remains an idempotent success.
    const [r1, r2] = await Promise.all([verify(rawToken), verify(rawToken)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 200]);

    // Exactly ONE partner for this company — scoped, not a global count.
    expect(await countPartnersByName(companyName)).toBe(1);
    expect(await countUsersByEmail(email)).toBe(1);
  });

  it('an address registered between step 1 and step 2 yields sign_in and creates no duplicate tenant', async () => {
    const marker = uniq();
    const pendingCompany = `PendingCo-${marker}`;
    const email = `between-${marker}@example.com`;

    // Park the pending registration for `email`...
    const { rawToken } = await park(pendingCompany, email);

    // ...then the address gets registered by some OTHER flow before the click
    // (a different partner + user holding the same address).
    const otherPartner = await createPartner({ name: `OtherCo-${marker}` });
    await createUser({ partnerId: otherPartner.id, email, withMembership: true });
    const [before] = await getTestDb().select({
      purchaseSelection: partners.purchaseSelection, plan: partners.plan, maxDevices: partners.maxDevices,
    }).from(partners).where(eq(partners.id, otherPartner.id));
    expect(before!.purchaseSelection).toBeNull();

    const res = await verify(rawToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      verified: false,
      status: 'sign_in',
      signupIntent: { intent: 'cloud' },
    });

    // No DUPLICATE tenant: the pending company was never created, and the address
    // still resolves to exactly the one pre-existing account.
    expect(await countPartnersByName(pendingCompany)).toBe(0);
    expect(await countUsersByEmail(email)).toBe(1);
    const [after] = await getTestDb().select({
      purchaseSelection: partners.purchaseSelection, plan: partners.plan, maxDevices: partners.maxDevices,
    }).from(partners).where(eq(partners.id, otherPartner.id));
    expect(after).toEqual(before);
  });
});

describe('sign-up link secrecy — real Postgres, real Redis and the real mail queue', () => {
  const SIGNUP_PASSWORD = 'Sup3rSecure!Passw0rd';

  /** Every stored request, as somebody reads it who has the database but not the key. */
  async function everythingInMailLinks(): Promise<string> {
    const rows = JSON.stringify(await getTestDb().select().from(mailLinks));
    const parts = [...rows.matchAll(/enc:[A-Za-z0-9:._-]+/g)]
      .flatMap((m) => m[0].split(/[:.]/))
      .flatMap((part) => [Buffer.from(part, 'base64').toString('latin1'), Buffer.from(part, 'base64url').toString('utf8')]);
    expect(parts.length).toBeGreaterThan(0);
    return [rows, ...parts].join('\n');
  }

  /** Every readable copy of every value in Redis; sealed values are also decoded, with no key. */
  async function everythingInRedis(): Promise<string> {
    const redis = getTestRedis();
    const out: string[] = [];
    const decodeSealed = (v: string) => {
      out.push(v);
      if (v.startsWith('sg1.')) out.push(Buffer.from(v.split('.')[1] ?? '', 'base64url').toString('utf8'));
    };
    for (const key of await redis.keys('*')) {
      out.push(key);
      const type = await redis.type(key);
      if (type === 'string') decodeSealed((await redis.get(key)) ?? '');
      else if (type === 'hash') Object.entries(await redis.hgetall(key)).forEach(([f, v]) => { out.push(f); decodeSealed(v); });
      else if (type === 'list') (await redis.lrange(key, 0, -1)).forEach(decodeSealed);
      else if (type === 'set') (await redis.smembers(key)).forEach(decodeSealed);
      else if (type === 'zset') (await redis.zrange(key, 0, -1)).forEach(decodeSealed);
      else if (type === 'stream') {
        for (const [, fields] of await redis.xrange(key, '-', '+')) fields.forEach(decodeSealed);
      }
    }
    return out.join('\n');
  }

  function tokenForms(rawToken: string): string[] {
    const bytes = Buffer.from(rawToken, 'base64url');
    return [rawToken, bytes.toString('hex'), bytes.toString('base64'), encodeURIComponent(rawToken)];
  }

  async function signUp(email: string, companyName: string) {
    const res = await app.request('/auth/register-partner', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'integration-test/1.0' },
      body: JSON.stringify({ companyName, email, password: SIGNUP_PASSWORD, name: 'New Admin', acceptTerms: true }),
    });
    expect(res.status).toBe(200);
  }

  /** Run the real worker until `count` attempts have finished (completed or failed). */
  async function runWorker(count: number): Promise<void> {
    let seen = 0;
    let worker: Worker<AuthEmailJob> | undefined;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('auth-email worker did not finish in time')), 20_000);
      const done = () => {
        seen += 1;
        if (seen >= count) {
          clearTimeout(timer);
          resolve();
        }
      };
      worker = new Worker<AuthEmailJob>(
        AUTH_EMAIL_QUEUE,
        async (job: Job<AuthEmailJob>) => handleAuthEmailJob(job.data),
        { connection: getBullMQConnection(), concurrency: 1 },
      );
      worker.on('completed', done);
      worker.on('failed', done);
    });
    await worker?.close();
  }

  beforeEach(() => {
    mailBox.verifications.length = 0;
    mailBox.failNextVerification = false;
  });

  it('the mailed link verifies, and neither the database nor any key, value or job in Redis carries its token', async () => {
    const marker = uniq();
    const email = `secret-${marker}@example.com`;
    const companyName = `SecretCo-${marker}`;

    // First attempt fails at the mail transport: the job keeps its failure
    // record (reason and stack) in Redis, as a failed job is retained.
    mailBox.failNextVerification = true;
    await signUp(email, companyName);
    await runWorker(1);
    expect(mailBox.verifications).toHaveLength(0);

    // A minute later the timer queues it again, and this attempt sends.
    const failedJob = await everythingInRedis();
    await getTestDb().update(mailLinks).set({ mailNotBefore: new Date(0) });
    expect((await sweepMailLinks()).queued).toBe(1);
    await runWorker(1);
    expect(mailBox.verifications).toHaveLength(1);
    const { to, verificationUrl } = mailBox.verifications[0]!;
    expect(to).toBe(email);
    const rawToken = new URL(verificationUrl).searchParams.get('token')!;
    expect(Buffer.from(rawToken, 'base64url').length).toBe(32);

    // The scan reads the queue's job records, and a job names a stored request only.
    const [request] = await getTestDb().select().from(mailLinks);
    expect(failedJob).toContain(request!.id);
    const stored = await everythingInMailLinks();
    expect(stored).toContain(createHash('sha256').update(rawToken).digest('hex'));
    for (const form of tokenForms(rawToken)) {
      expect(stored).not.toContain(form);
      expect(failedJob).not.toContain(form);
      expect(await everythingInRedis()).not.toContain(form);
    }

    // The honest flow still works end to end.
    const binding = await bootstrapAuthBinding();
    const res = await app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'integration-test/1.0', cookie: binding.cookie },
      body: JSON.stringify({ token: rawToken, password: SIGNUP_PASSWORD }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).verified).toBe(true);
  }, 60_000);

  /** Plain, hex, base64 and base64url (at every byte alignment) forms of a value. */
  function encodedForms(value: string): string[] {
    const forms = [value, Buffer.from(value, 'utf8').toString('hex'), encodeURIComponent(value)];
    for (const pad of ['', 'a', 'aa']) {
      const bytes = Buffer.from(pad + value, 'utf8');
      forms.push(bytes.toString('base64').slice(4, -4), bytes.toString('base64url').slice(4, -4));
    }
    return forms;
  }

  it('the stored sign-up holds no readable field, and the verified account carries the fields submitted', async () => {
    const marker = uniq();
    const email = `wholebody-${marker}@example.com`;
    const companyName = `WholeBodyCo-${marker}`;

    await signUp(email, companyName);
    await runWorker(1);
    expect(mailBox.verifications).toHaveLength(1);
    const rawToken = new URL(mailBox.verifications[0]!.verificationUrl).searchParams.get('token')!;

    // The stored sign-up as somebody sees it who can read the database.
    const storedRenderings = await everythingInMailLinks();
    const dumpBeforeVerify = await everythingInRedis();

    const binding = await bootstrapAuthBinding();
    const res = await app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'integration-test/1.0', cookie: binding.cookie },
      body: JSON.stringify({ token: rawToken, password: SIGNUP_PASSWORD }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).verified).toBe(true);

    // The account is created from the stored record, with the fields submitted.
    const [account] = await getTestDb().execute(sql`
      SELECT u.name AS "userName", u.password_hash AS "passwordHash", p.name AS "partnerName"
      FROM users u JOIN partners p ON p.id = u.partner_id
      WHERE u.email = ${email}
    `) as unknown as Array<{ userName: string; passwordHash: string; partnerName: string }>;
    expect(account).toBeDefined();
    expect(account!.userName).toBe('New Admin');
    expect(account!.partnerName).toBe(companyName);
    expect(account!.passwordHash.startsWith('$argon2')).toBe(true);

    // None of it was readable in the stored sign-up, and nothing of it is left
    // once the account exists. Nor was the password hash or the token in Redis.
    const [used] = await getTestDb().select().from(mailLinks);
    expect(used!.payload).toBeNull();
    for (const value of [email, companyName, 'New Admin', 'integration-test/1.0', account!.passwordHash, rawToken]) {
      for (const form of encodedForms(value)) {
        expect(storedRenderings).not.toContain(form);
      }
    }
    for (const value of [account!.passwordHash, rawToken]) {
      for (const form of encodedForms(value)) {
        expect(dumpBeforeVerify).not.toContain(form);
      }
    }
  }, 60_000);
});

describe('SR2-22 forgot-password — real Postgres', () => {
  it('the REQUEST advances no epoch and makes no link; the WORKER does both', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `fp-${uniq()}@example.com`;
    const user = await createUser({ partnerId: partner.id, status: 'active', email, withMembership: true });

    const epochBefore = await resetEpoch(user.id);

    // THE REQUEST: does no conditional work — it stores a request and returns a
    // fixed body. No epoch advance, no link.
    const res = await app.request('/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      message: 'If this email exists, a reset link will be sent.',
    });
    expect(await resetEpoch(user.id)).toBe(epochBefore);
    const [request, ...others] = await getTestDb().select().from(mailLinks);
    expect(others).toEqual([]);
    expect(request).toMatchObject({ purpose: 'password_reset', tokenHash: null, mailState: 'waiting' });

    // THE WORKER (out of the observable path) does BOTH: advances the generation
    // and gives the request its one link, bound to that generation.
    await handleAuthEmailJob({ kind: 'mail-link', id: request!.id });

    expect(await resetEpoch(user.id)).toBe(epochBefore + 1);
    const [linked] = await getTestDb().select().from(mailLinks);
    expect(await peekMailLink('password_reset', linked!.tokenHash!)).toMatchObject({
      status: 'ok',
      claims: { userId: user.id, passwordResetEpoch: epochBefore + 1, email },
    });
  });

  it('an unknown address leaves password_reset_epoch untouched everywhere', async () => {
    // A bystander whose generation must not move.
    const partner = await createPartner({ status: 'active' });
    const bystander = await createUser({
      partnerId: partner.id,
      status: 'active',
      email: `bystander-${uniq()}@example.com`,
      withMembership: true,
    });
    const epochBefore = await resetEpoch(bystander.id);

    // Unknown address, through both the request AND the worker — neither may
    // touch any generation, and the worker must not throw.
    const unknown = `nobody-${uniq()}@nowhere.test`;
    const res = await app.request('/auth/forgot-password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: unknown }),
    });
    expect(res.status).toBe(200);
    const [request] = await getTestDb().select().from(mailLinks);
    await expect(handleAuthEmailJob({ kind: 'mail-link', id: request!.id })).resolves.toBeUndefined();

    expect(await resetEpoch(bystander.id)).toBe(epochBefore);
  });
});

describe('SR2-23 login lockout — real Postgres', () => {
  it('a locked account and an unknown account return identical status AND body', async () => {
    const partner = await createPartner({ status: 'active' });
    const email = `locked-${uniq()}@example.com`;
    const password = 'Sup3rSecure!Passw0rd';
    const user = await createUser({
      partnerId: partner.id,
      status: 'active',
      email,
      password,
      withMembership: true,
    });
    void user;

    // Lock the account by tripping the per-account failure counter over the
    // threshold (default 5). Uses the SAME Redis the login route reads.
    const redis = getTestRedis();
    let locked = false;
    for (let i = 0; i < 6 && !locked; i++) {
      const r = await reserveAccountAttempt(redis, email);
      locked = r.reachesLimit;
    }
    expect(locked).toBe(true);

    // A LOCKED account (correct password, but denied) and an UNKNOWN account must
    // be indistinguishable: same status AND same body.
    const lockedRes = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const unknownRes = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `ghost-${uniq()}@nowhere.test`, password }),
    });

    expect(lockedRes.status).toBe(401);
    expect(unknownRes.status).toBe(lockedRes.status);
    expect(await lockedRes.json()).toEqual(await unknownRes.json());
  });
});

// ---------------------------------------------------------------------------
// App bootstrap. getConfig() (hit by the step-2 registration hook) throws unless
// validateConfig() ran at "startup", so run it here with throwaway key material.
// ---------------------------------------------------------------------------
let app: Hono;

beforeAll(async () => {
  process.env.IS_HOSTED = 'true';
  process.env.APP_ENCRYPTION_KEY ||= 'integration-test-app-encryption-key-not-a-real-secret';
  process.env.MFA_ENCRYPTION_KEY ||= 'integration-test-mfa-encryption-key-not-a-real-secret';

  const { validateConfig } = await import('../../config/validate');
  validateConfig();

  const { Hono: HonoCtor } = await import('hono');
  const { authRoutes } = await import('../../routes/auth');
  app = new HonoCtor();
  app.route('/auth', authRoutes);
});

beforeEach(async () => {
  // createPartner copies its admin permissions from the system "Partner Admin"
  // role; the step-2 registration path needs it to exist. cleanupDatabase()
  // (global beforeEach) truncates roles, so re-seed each test. Redis is flushed
  // by cleanupDatabase() too, resetting all rate-limit + lockout + reset keys.
  await getTestDb().execute(sql`
    INSERT INTO roles (partner_id, scope, name, description, is_system, force_mfa)
    VALUES (NULL, 'partner', 'Partner Admin', 'System partner admin', true, false)
  `);
});
