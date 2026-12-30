/**
 * SR2-21 email-first partner registration — REAL DATABASE.
 *
 * Two properties can only be proven against real Postgres:
 *
 * 1. Step 1 (`POST /auth/register-partner`) creates NO tenant. The request
 *    parks a pending record in Redis and returns a fixed generic body; there is
 *    no user / partner / role / org row until the verification link is clicked.
 *
 * 2. The MFA-policy assurance at the auto-login mint. That mint now happens in
 *    step 2 (`POST /auth/verify-email`), after `createPartner` COMMITS its own
 *    transaction. The re-fetch of the partner/role rows therefore runs on a
 *    fresh system-context connection that SEES the committed rows — so the
 *    Task-2 fail-open (reading still-uncommitted signup rows on a second
 *    connection → policy always "not required" → vacuous `mfa: true`) cannot
 *    recur. A MOCKED resolver can never prove that: the whole point is "the
 *    resolver reads real committed rows at mint time". This file exercises the
 *    real resolver path against real Postgres, with the policy facts written by
 *    the real signup transaction.
 *
 * Constructing the required-policy condition:
 *   Role axis — `createPartner()` stores force_mfa = true on the tenant
 *   Partner Admin row itself (RMM-QA-164): exercised on the REAL row.
 *   Settings axis — since 2026-09-18 `createPartner()` also writes
 *   `security.requireMfa = true` (applyNewPartnerDefaultSettings, spec
 *   docs/superpowers/specs/2026-09-18-mfa-required-default-new-partners-design.md):
 *   ALSO exercised on the real row, no trigger.
 *   The kill-switch control below is the only case that still needs a
 *   BEFORE INSERT trigger — it must produce a tenant where NOTHING requires
 *   MFA, which the real creation path can no longer mint, so it injects
 *   `requireMfa:false` and turns the role force off
 *   (MFA_FORCE_FOR_PARTNER_ADMIN is read at call time, config/env.ts).
 *
 * ENABLE_2FA is set to 'true' before the dynamic imports on purpose: with
 * it off, login/verify short-circuit to mfa: true and every `mfa: false`
 * assertion here would be vacuous (verifier concern 4).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getTestDb, getTestRedis } from './setup';
import { bootstrapAuthBinding } from './db-utils';
import { hashPassword } from '../../services/password';

// Step 2 confirms the password chosen at step 1, so the parked registration
// carries a real hash of it and every click sends it.
const SIGNUP_PASSWORD = 'Sup3rSecure!Passw0rd';
let signupHash: Promise<string> | undefined;
function signupPasswordHash(): Promise<string> {
  signupHash ??= hashPassword(SIGNUP_PASSWORD);
  return signupHash;
}

import './setup';

let app: Hono;
let createPendingRegistration: typeof import('../../services/pendingRegistration')['createPendingRegistration'];

interface MintedRegistration {
  status: number;
  body: any;
  accessClaims: Record<string, unknown>;
}

function decodeJwtClaims(token: string): Record<string, unknown> {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('access token has no payload segment');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

/** Seed the system "Partner Admin" role that `createPartner` copies permissions from. */
async function seedSystemPartnerAdminRole(): Promise<void> {
  const db = getTestDb();
  await db.execute(sql`
    INSERT INTO roles (partner_id, scope, name, description, is_system, force_mfa)
    VALUES (NULL, 'partner', 'Partner Admin', 'System partner admin', true, true)
  `);
}

async function installTrigger(name: string, body: string): Promise<void> {
  const db = getTestDb();
  await db.execute(sql.raw(`
    CREATE OR REPLACE FUNCTION ${name}_fn() RETURNS trigger AS $$
    BEGIN
      ${body}
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
  `));
}

async function attachTrigger(name: string, table: string): Promise<void> {
  const db = getTestDb();
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`));
  await db.execute(sql.raw(
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`,
  ));
}

async function dropTriggers(): Promise<void> {
  const db = getTestDb();
  await db.execute(sql.raw('DROP TRIGGER IF EXISTS breeze_test_partner_no_require_mfa ON partners'));
}

function emailFor(companyName: string): string {
  return `admin@${companyName.toLowerCase().replace(/[^a-z0-9]/g, '')}.test`;
}

/** A stored sign-up with a link, as the worker leaves it when the mail is out. */
async function parkedLink(record: Parameters<typeof createPendingRegistration>[0]): Promise<string> {
  const { attachToken, claimMail } = await import('../../services/mailLinks/store');
  const claim = await claimMail(await createPendingRegistration(record));
  const token = randomBytes(32).toString('base64url');
  expect(await attachToken(claim!, token, {})).toBe(true);
  return token;
}

/** Step 1 as a real HTTP request — parks a pending record, creates no tenant. */
async function registerPartnerStep1(companyName: string) {
  return app.request('/auth/register-partner', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'integration-test/1.0' },
    body: JSON.stringify({
      companyName,
      email: emailFor(companyName),
      password: 'Sup3rSecure!Passw0rd',
      name: 'New Admin',
      acceptTerms: true,
    }),
  });
}

/**
 * Park a pending registration directly (step-1 attribution baked in) and then
 * drive step 2 (`/auth/verify-email`) — the ONLY registration mint site now.
 */
async function parkAndVerify(companyName: string): Promise<MintedRegistration> {
  const rawToken = await parkedLink({
    email: emailFor(companyName),
    companyName,
    name: 'New Admin',
    passwordHash: await signupPasswordHash(),
    acceptTerms: true,
    termsVersion: 'v1',
    hostedExpectation: true,
    signupIp: '203.0.113.7',
    signupUserAgent: 'integration-signup/1.0',
  });

  // /auth/verify-email mints the auto-login session, so it now requires a
  // durable session-binding cookie the way a real browser client would send.
  const binding = await bootstrapAuthBinding();
  const res = await app.request('/auth/verify-email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'mail-scanner/9.9 (link-prefetch)',
      cookie: binding.cookie,
    },
    body: JSON.stringify({ token: rawToken, password: SIGNUP_PASSWORD }),
  });
  const body = await res.json();
  return {
    status: res.status,
    body,
    accessClaims: res.status === 200 && body.tokens ? decodeJwtClaims(body.tokens.accessToken) : {},
  };
}

describe('SR2-21 email-first partner registration (real DB)', () => {
  beforeAll(async () => {
    // Module-level consts in routes/auth/schemas.ts must be set BEFORE the route
    // modules are first evaluated — hence dynamic import here.
    process.env.ENABLE_REGISTRATION = 'true';
    process.env.ENABLE_2FA = 'true';
    process.env.IS_HOSTED = 'true';
    process.env.MFA_FORCE_FOR_PARTNER_ADMIN = 'true';

    // The step-2 hook dispatch calls getConfig(), which throws unless
    // validateConfig() ran at "startup" — do it here (throwaway key material).
    process.env.APP_ENCRYPTION_KEY ||= 'integration-test-app-encryption-key-not-a-real-secret';
    process.env.MFA_ENCRYPTION_KEY ||= 'integration-test-mfa-encryption-key-not-a-real-secret';
    const { validateConfig } = await import('../../config/validate');
    validateConfig();

    ({ createPendingRegistration } = await import('../../services/pendingRegistration'));
    const { registerRoutes } = await import('../../routes/auth/register');
    const { verifyEmailRoutes } = await import('../../routes/auth/verifyEmail');
    app = new Hono();
    app.route('/auth', registerRoutes);
    app.route('/auth', verifyEmailRoutes);
  });

  beforeEach(async () => {
    await dropTriggers();
    await seedSystemPartnerAdminRole();
    // register-partner is rate-limited 3/hour and verify-email 10/300 per client
    // fingerprint; every test posts from the same fingerprint.
    await getTestRedis().flushall();
  });

  afterEach(async () => {
    await dropTriggers();
  });

  it('step 1 creates NO user and NO partner (email-first — nothing until the click)', async () => {
    const res = await registerPartnerStep1('NoTenantYetCo');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      message: 'If registration can proceed, you will receive next steps shortly.',
    });

    const db = getTestDb();
    const users = await db.execute(sql`SELECT COUNT(*)::int AS n FROM users`);
    const partners = await db.execute(sql`SELECT COUNT(*)::int AS n FROM partners`);
    expect(users[0]?.n).toBe(0);
    expect(partners[0]?.n).toBe(0);
  });

  it('step 2 creates the partner and stamps email_verified_at (the click proves the address)', async () => {
    const { status, body } = await parkAndVerify('VerifiedCo');
    expect(status).toBe(200);
    expect(body.verified).toBe(true);
    expect(body.partner?.id).toBeTruthy();

    const db = getTestDb();
    const rows = await db.execute(sql`
      SELECT u.email_verified_at AS u_verified, p.email_verified_at AS p_verified
      FROM users u JOIN partners p ON p.id = ${body.partner.id}
      WHERE u.id = ${body.user.id}
    `);
    expect(rows[0]?.u_verified).not.toBeNull();
    expect(rows[0]?.p_verified).not.toBeNull();
  });

  it('stores force_mfa=true on the real createPartner row and does NOT mint mfa=true (role axis, no trigger — RMM-QA-164)', async () => {
    const { status, body, accessClaims } = await parkAndVerify('ForceMfaCo');
    expect(status).toBe(200);

    const db = getTestDb();
    const stored = await db.execute(sql`
      SELECT r.force_mfa, r.is_system FROM roles r
      WHERE r.partner_id = ${body.partner.id} AND r.name = 'Partner Admin'
    `);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.is_system).toBe(true);
    expect(stored[0]?.force_mfa).toBe(true);

    // The user holds NO factor and policy REQUIRES one → no MFA claim, and the
    // response must push them into enrollment.
    expect(body.user.mfaEnabled).toBe(false);
    expect(accessClaims.mfa).toBe(false);
    expect(accessClaims.mfa_src).toBeUndefined();
    expect(body.mfaEnrollmentRequired).toBe(true);
    expect(body.enrollUrl).toBe('/auth/mfa/setup');
  });

  it('stores security.requireMfa=true on the real createPartner row and does NOT mint mfa=true (settings axis, no trigger — spec 2026-09-18 D1)', async () => {
    const { status, body, accessClaims } = await parkAndVerify('RequireMfaCo');
    expect(status).toBe(200);

    const db = getTestDb();
    const rows = await db.execute(sql`
      SELECT settings -> 'security' ->> 'requireMfa' AS require_mfa,
             settings -> 'ticketing' -> 'inbound' ->> 'enabled' AS inbound_enabled
      FROM partners WHERE id = ${body.partner.id}
    `);
    expect(rows[0]?.require_mfa).toBe('true');
    // The other new-partner default still lands alongside it.
    expect(rows[0]?.inbound_enabled).toBe('false');

    expect(accessClaims.mfa).toBe(false);
    expect(body.mfaEnrollmentRequired).toBe(true);
  });

  it('still mints mfa=true when NOTHING requires MFA (control — settings opted out by trigger + kill switch off)', async () => {
    // Since 2026-09-18 the real creation path writes requireMfa=true, so a
    // tenant where nothing requires MFA cannot be produced by createPartner
    // alone. Invert the trigger: strip the settings axis, and turn the role
    // axis off through the documented relief valve (mfaForcePartnerAdmin()
    // reads the env at call time, so no re-import is needed). If this control
    // ever mints mfa=false, the assertions above have stopped depending on the
    // stored flags and are vacuous.
    await installTrigger(
      'breeze_test_partner_no_require_mfa',
      `NEW.settings := COALESCE(NEW.settings, '{}'::jsonb) || '{"security":{"requireMfa":false}}'::jsonb;`,
    );
    await attachTrigger('breeze_test_partner_no_require_mfa', 'partners');

    const previous = process.env.MFA_FORCE_FOR_PARTNER_ADMIN;
    process.env.MFA_FORCE_FOR_PARTNER_ADMIN = 'false';
    try {
      const { status, accessClaims, body } = await parkAndVerify('KillSwitchCo');
      expect(status).toBe(200);
      const rows = await getTestDb().execute(sql`
        SELECT settings -> 'security' ->> 'requireMfa' AS require_mfa
        FROM partners WHERE id = ${body.partner.id}
      `);
      expect(rows[0]?.require_mfa).toBe('false');
      expect(accessClaims.mfa).toBe(true);
      expect(body.mfaEnrollmentRequired).toBe(false);
    } finally {
      process.env.MFA_FORCE_FOR_PARTNER_ADMIN = previous;
    }
  });

  it('a second click on the same token is a no-op — one winner, generic 400 on the loser', async () => {
    const rawToken = await parkedLink({
      email: emailFor('SingleWinnerCo'),
      companyName: 'SingleWinnerCo',
      name: 'New Admin',
      passwordHash: await signupPasswordHash(),
      acceptTerms: true,
      termsVersion: 'v1',
      hostedExpectation: true,
      signupIp: '203.0.113.7',
      signupUserAgent: 'integration-signup/1.0',
    });

    const binding = await bootstrapAuthBinding();
    const first = await app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: binding.cookie },
      body: JSON.stringify({ token: rawToken, password: SIGNUP_PASSWORD }),
    });
    expect(first.status).toBe(200);

    const second = await app.request('/auth/verify-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: binding.cookie },
      body: JSON.stringify({ token: rawToken, password: SIGNUP_PASSWORD }),
    });
    expect(second.status).toBe(400);
    expect(await second.json()).toEqual({ error: 'Invalid or expired verification link' });

    // Exactly one partner was created.
    const db = getTestDb();
    const rows = await db.execute(sql`SELECT COUNT(*)::int AS n FROM partners`);
    expect(rows[0]?.n).toBe(1);
  });
});
