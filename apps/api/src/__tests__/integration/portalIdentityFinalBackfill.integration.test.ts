/**
 * Portal registration W10 (#11387) PR-A, plan D3: the final identity backfill
 * at the release-N boundary (2027-01-30-140000-portal-identity-final-backfill.sql).
 *
 * Every case runs inside ONE superuser postgres.js transaction that is always
 * rolled back (template: portalAccessPolicyMigration.integration.test.ts), so
 * seeded drift and the replay leave the fresh-migrated schema untouched.
 *
 * Proven:
 *  - a never-backfilled legacy pair gets its identity (`migrated`), on the
 *    login's own org (inv. 4), so the identity lookup — the add-in exchange's
 *    only way to find an account now — reaches the ORIGINAL account, disabled
 *    or not, instead of letting JIT mint a fresh active login;
 *  - a pair whose (issuer, subject) is linked to another login is skipped and
 *    counted with a WARNING, never refused;
 *  - FAIL CLOSED (plan D8): a complete legacy pair that no identity reserves
 *    (its login already holds a different Entra identity) refuses the whole
 *    file, because from release N nothing else would refuse a JIT login for it;
 *  - a mismatched pair whose key another login holds, and a half-populated
 *    row, are only counted (no refusal is lost);
 *  - a re-apply inserts nothing; the file elects system scope first.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/portalIdentityFinalBackfill.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { createOrganization, createPartner } from './db-utils';
import { RESTORE_PORTAL_USERS_LEGACY_ENTRA_SQL } from './fixtures/portalUsersLegacyEntraColumns';

const MIGRATION = '2027-01-30-140000-portal-identity-final-backfill.sql';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';
type Tx = postgres.TransactionSql<Record<string, unknown>>;
class Rollback extends Error { constructor() { super('intentional rollback'); } }

const loadMigration = () => readFile(new URL(`../../../migrations/${MIGRATION}`, import.meta.url), 'utf8');
const entraIssuer = (tid: string) => `https://login.microsoftonline.com/${tid}/v2.0`;

async function inRolledBackTx(body: (tx: Tx, notices: string[]) => Promise<void>): Promise<void> {
  const notices: string[] = [];
  const client = postgres(DATABASE_URL, { max: 1, onnotice: (n) => { notices.push(`${n.severity}: ${n.message}`); } });
  try {
    await client.begin(async (tx) => {
      // W10 PR-B dropped the legacy portal_users Entra objects this file reads;
      // put them back inside the rolled-back transaction (fixture header).
      await (tx as unknown as Tx).unsafe(RESTORE_PORTAL_USERS_LEGACY_ENTRA_SQL);
      await body(tx as unknown as Tx, notices);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  } finally {
    await client.end({ timeout: 1 });
  }
}

async function newOrg(): Promise<string> {
  const partner = await createPartner();
  return (await createOrganization({ partnerId: partner.id })).id;
}

/** A login written by a pre-W2 binary: legacy pair set, no identity row. */
async function seedLegacyLogin(tx: Tx, orgId: string, opts: { tid?: string | null; oid?: string | null; status?: string } = {}) {
  const id = randomUUID();
  const status = opts.status ?? 'active';
  await tx`
    INSERT INTO portal_users (id, org_id, email, auth_method, status, browser_access, disabled_by, entra_oid, entra_tenant_id)
    VALUES (${id}, ${orgId}, ${`${id}@w10-backfill.test`}, 'entra', ${status}, 'none',
            ${status === 'disabled' ? 'msp' : null}, ${opts.oid ?? null}, ${opts.tid ?? null})`;
  return id;
}

async function seedIdentity(tx: Tx, orgId: string, portalUserId: string, tid: string, oid: string) {
  await tx`
    INSERT INTO portal_user_identities (org_id, portal_user_id, provider, issuer, subject, entra_tenant_id, linked_via)
    VALUES (${orgId}, ${portalUserId}, 'entra', ${entraIssuer(tid)}, ${oid}, ${tid}, 'jit')`;
}

/** The add-in exchange's lookup (findPortalUserIdByEntraIdentity): identity key only. */
async function loginByIdentity(tx: Tx, tid: string, oid: string) {
  const rows = await tx<{ portal_user_id: string; org_id: string; linked_via: string }[]>`
    SELECT i.portal_user_id, i.org_id, i.linked_via FROM portal_user_identities i
     WHERE i.issuer = ${entraIssuer(tid)} AND i.subject = ${oid}`;
  return rows[0] ?? null;
}

describe(MIGRATION, () => {
  it('starts with the system-scope line and contains no DDL', async () => {
    const text = await loadMigration();
    const firstStatement = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith('--'));
    expect(firstStatement).toBe("SELECT set_config('breeze.scope', 'system', true);");
    const code = text.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(code).not.toMatch(/\b(ALTER|DROP|CREATE)\s+(TABLE|INDEX|TRIGGER|FUNCTION|POLICY)\b/i);
  });

  it('backfills a never-backfilled pair onto the login (inv. 4), so the identity lookup reaches the original DISABLED account', async () => {
    const orgId = await newOrg();
    const tid = randomUUID();
    const oid = randomUUID();
    await inRolledBackTx(async (tx, notices) => {
      const original = await seedLegacyLogin(tx, orgId, { tid, oid, status: 'disabled' });
      expect(await loginByIdentity(tx, tid, oid)).toBeNull();

      await tx.unsafe(await loadMigration());

      expect(await loginByIdentity(tx, tid, oid)).toEqual({ portal_user_id: original, org_id: orgId, linked_via: 'migrated' });
      // The account itself is untouched: still disabled, so the exchange refuses it.
      const [acct] = await tx<{ status: string; browser_access: string }[]>`SELECT status, browser_access FROM portal_users WHERE id = ${original}`;
      expect(acct).toEqual({ status: 'disabled', browser_access: 'none' });
      expect(notices.some((n) => /final backfill inserted 1 identit/.test(n))).toBe(true);
    });
  });

  it('skips a pair whose (issuer, subject) is linked to another login, and WARNs the count (never refuses)', async () => {
    const orgId = await newOrg();
    const tid = randomUUID();
    const oid = randomUUID();
    await inRolledBackTx(async (tx, notices) => {
      const holder = await seedLegacyLogin(tx, orgId);
      await seedIdentity(tx, orgId, holder, tid, oid);
      const drifted = await seedLegacyLogin(tx, orgId, { tid, oid });

      await tx.unsafe(await loadMigration());

      expect((await loginByIdentity(tx, tid, oid))!.portal_user_id).toBe(holder);
      const [row] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM portal_user_identities WHERE portal_user_id = ${drifted}`;
      expect(row!.n).toBe(0);
      expect(notices.some((n2) => /WARNING: portal_users: 1 legacy Entra pair\(s\) still have no identity/.test(n2))).toBe(true);
    });
  });

  it('FAILS CLOSED (plan D8) when a login holds a legacy pair no identity reserves and a different Entra identity of its own — nothing is changed', async () => {
    const orgId = await newOrg();
    const tid = randomUUID();
    await inRolledBackTx(async (tx) => {
      const mismatched = await seedLegacyLogin(tx, orgId, { tid, oid: 'legacy-oid' });
      await seedIdentity(tx, orgId, mismatched, tid, 'identity-oid');
      const neverBackfilled = await seedLegacyLogin(tx, orgId, { tid: randomUUID(), oid: randomUUID() });
      // Disabling the account does not clear the refusal: only the pair or the identity does.
      await tx`UPDATE portal_users SET status = 'disabled', disabled_by = 'msp' WHERE id = ${mismatched}`;

      let error: { code?: string; message?: string; hint?: string } | null = null;
      try {
        await tx.savepoint(async (sp) => { await sp.unsafe(await loadMigration()); });
      } catch (e) {
        error = e as typeof error;
      }
      expect(error).toMatchObject({ code: 'P0001' });
      expect(error!.message).toMatch(/final backfill refused: 1 portal_users row\(s\) hold a legacy Entra pair/);
      expect(error!.hint).toMatch(/2026-11-21-100000-portal-entra-columns-drop-preflight\.sql \(query blocking_unreserved_pairs\)/);
      expect(error!.hint).toMatch(/Disabling the account does not clear this/);
      // The whole file rolled back: not even the repairable row was backfilled.
      const [row] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM portal_user_identities WHERE portal_user_id = ${neverBackfilled}`;
      expect(row!.n).toBe(0);
    });
  });

  it('only WARNs (never refuses) a mismatched pair whose key another login holds, and a half-populated row: neither loses a refusal', async () => {
    const orgId = await newOrg();
    const tid = randomUUID();
    await inRolledBackTx(async (tx, notices) => {
      const holder = await seedLegacyLogin(tx, orgId);
      await seedIdentity(tx, orgId, holder, tid, 'held-oid');
      const mismatched = await seedLegacyLogin(tx, orgId, { tid, oid: 'held-oid' });
      await seedIdentity(tx, orgId, mismatched, tid, 'identity-oid');
      const half = await seedLegacyLogin(tx, orgId, { tid: null, oid: randomUUID() });

      await tx.unsafe(await loadMigration());

      const rows = await tx<{ portal_user_id: string; subject: string }[]>`
        SELECT portal_user_id, subject FROM portal_user_identities WHERE portal_user_id IN (${mismatched}, ${half})`;
      expect(rows).toEqual([{ portal_user_id: mismatched, subject: 'identity-oid' }]);
      expect(notices.some((n) => /WARNING: portal_users: 1 legacy Entra pair\(s\) disagree/.test(n))).toBe(true);
      expect(notices.some((n) => /WARNING: portal_users: 1 row\(s\) have only one of entra_oid\/entra_tenant_id/.test(n))).toBe(true);
    });
  });

  it('on a database that already ran the W10 drop, it skips cleanly (fresh-install / skipped-version replay)', async () => {
    await inRolledBackTx(async (tx, notices) => {
      await tx.unsafe('ALTER TABLE public.portal_users DROP COLUMN entra_oid, DROP COLUMN entra_tenant_id');
      await tx.unsafe(await loadMigration());
      expect(notices.some((n) => /final backfill skipped \(portal_users\.entra_\* already dropped\)/.test(n))).toBe(true);
    });
  });

  describe('as the unprivileged application role under forced RLS', () => {
    // The cases above run as a superuser, which bypasses RLS, so they prove
    // only that the system-scope line is TEXT. These apply the same file as
    // breeze_app (NOBYPASSRLS, subject to FORCE ROW LEVEL SECURITY) with the
    // scope still unelected ('none') when the file starts. Seeding happens
    // first, as the superuser; the role switch comes after.
    const SCOPE_LINE = "SELECT set_config('breeze.scope', 'system', true);";

    async function asAppRole(tx: Tx) {
      await tx.unsafe('SET LOCAL ROLE breeze_app');
      const [who] = await tx<{ u: string; bypass: boolean; scope: string }[]>`
        SELECT current_user AS u,
               (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass,
               public.breeze_current_scope() AS scope`;
      // Guards against a vacuous pass: a BYPASSRLS role, or a scope already
      // elected by the fixtures, would make both cases below meaningless.
      expect(who).toEqual({ u: 'breeze_app', bypass: false, scope: 'none' });
    }

    const identityCount = async (tx: Tx, userId: string) =>
      (await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM portal_user_identities WHERE portal_user_id = ${userId}`)[0]!.n;

    it('with the system-scope line the backfill writes the identity rows', async () => {
      const orgId = await newOrg();
      const tid = randomUUID();
      const oid = randomUUID();
      await inRolledBackTx(async (tx, notices) => {
        const original = await seedLegacyLogin(tx, orgId, { tid, oid, status: 'disabled' });
        await asAppRole(tx);

        await tx.unsafe(await loadMigration());

        expect(notices.some((n) => /final backfill inserted 1 identit/.test(n))).toBe(true);
        expect(await identityCount(tx, original)).toBe(1);
      });
    });

    it('CONTROL: the same file without the system-scope line writes zero rows, silently', async () => {
      const orgId = await newOrg();
      await inRolledBackTx(async (tx, notices) => {
        const original = await seedLegacyLogin(tx, orgId, { tid: randomUUID(), oid: randomUUID() });
        await asAppRole(tx);

        const text = await loadMigration();
        const withoutScope = text.replace(SCOPE_LINE, '');
        // The mutation must have landed, or this control proves nothing.
        expect(withoutScope).not.toBe(text);
        expect(withoutScope).not.toContain("set_config('breeze.scope'");

        await tx.unsafe(withoutScope);

        // Forced RLS hides every portal_users row, so the INSERT ... SELECT
        // matches nothing and the refusal check counts nothing: no error.
        expect(notices.some((n) => /final backfill inserted 0 identities/.test(n))).toBe(true);
        // Read back as the superuser again: the row exists and still has no identity.
        await tx.unsafe('RESET ROLE');
        expect(await identityCount(tx, original)).toBe(0);
      });
    });
  });

  it('a re-apply inserts nothing', async () => {
    const orgId = await newOrg();
    await inRolledBackTx(async (tx, notices) => {
      await seedLegacyLogin(tx, orgId, { tid: randomUUID(), oid: randomUUID() });
      await tx.unsafe(await loadMigration());
      notices.length = 0;
      await tx.unsafe(await loadMigration());
      expect(notices.some((n) => /final backfill inserted 0 identities/.test(n))).toBe(true);
    });
  });
});
