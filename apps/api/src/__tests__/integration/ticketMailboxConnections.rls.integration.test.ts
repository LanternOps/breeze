/**
 * Functional forge proof for ticket_mailbox_connections.
 *
 * The table is partner-axis (RLS shape 3) and must be protected by the flat
 * public.breeze_has_partner_access(partner_id) policies. These tests run
 * through the real driver as the unprivileged app role under the integration
 * config; do not run them with plain unit-test Vitest config.
 *
 * Fixtures are deliberately re-seeded per test. The integration setup truncates
 * tenant data between tests, so a memoized fixture would be stale and vacuous.
 */
import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  db,
  withDbAccessContext,
  withSystemDbAccessContext,
  type DbAccessContext,
} from '../../db';
import { ticketMailboxConnections } from '../../db/schema/ticketMailbox';
import { connectImapMailbox } from '../../services/ticketMailbox/imapConnection';
import { probeImapMailbox } from '../../services/ticketMailbox/imapMailboxClient';
import { decryptSecret } from '../../services/secretCrypto';
import { createOrganization, createPartner } from './db-utils';
import {
  countConnectedMailboxes,
  disableConnection,
  getMailboxConnection,
  listMailboxConnections,
} from '../../services/ticketMailbox/connectionService';

vi.mock('../../services/ticketMailbox/imapMailboxClient');
afterEach(() => vi.unstubAllEnvs());

const runDb = it.runIf(!!process.env.DATABASE_URL);

function partnerCtx(partnerId: string): DbAccessContext {
  return {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: null,
    accessiblePartnerIds: [partnerId],
    userId: null,
  };
}

async function seedTwoPartners() {
  return withSystemDbAccessContext(async () => {
    const partnerA = await createPartner();
    const partnerB = await createPartner();
    return { partnerA, partnerB, partnerAContext: partnerCtx(partnerA.id) };
  });
}

async function captureCause(fn: () => Promise<unknown>): Promise<{ code?: string; message?: string } | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { cause?: { code?: string; message?: string } }).cause;
  }
}

describe('ticket_mailbox_connections RLS — partner-axis forge (breeze_app role)', () => {
  runDb('verifies before sealing credentials and refuses a reconnect that raced a disable', async () => {
    const { partnerA, partnerAContext } = await seedTwoPartners();
    vi.stubEnv('IS_HOSTED', 'false');
    vi.stubEnv('TICKET_MAILBOX_IMAP_ALLOWED_HOSTS', 'mail.example.com');
    vi.stubEnv('APP_ENCRYPTION_KEY_ID', 'imap-test-key');
    vi.stubEnv('APP_ENCRYPTION_KEY', '5e934ab4be76c3d9c0efa198224e5642c3a26e14f4a62d9dbb2a22435030f582');
    const input = {
      host: 'mail.example.com', folder: 'INBOX', username: 'support', password: 'test-app-password',
      mailboxAddress: 'imap@example.com', partnerId: partnerA.id, createdBy: null,
    };
    vi.mocked(probeImapMailbox).mockRejectedValueOnce(new Error('unreachable'));
    await expect(connectImapMailbox(input, partnerAContext)).rejects.toThrow('unreachable');
    expect(await withDbAccessContext(partnerAContext, () => listMailboxConnections(partnerA.id))).toEqual([]);

    const id = await connectImapMailbox(input, partnerAContext);
    if (!id) throw new Error('connect returned no row');
    const [row] = await withDbAccessContext(partnerAContext, () => db.select({
      password: ticketMailboxConnections.imapPasswordEncrypted,
    }).from(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, id)));
    expect(row?.password).toMatch(/^enc:v3:/);
    expect(decryptSecret(row?.password, { aad: `ticket_mailbox_connections.imap_password_encrypted:${id}` }))
      .toBe(input.password);

    vi.mocked(probeImapMailbox).mockImplementationOnce(async () => {
      expect(await withDbAccessContext(partnerAContext, () => disableConnection(id, partnerA.id))).toBe(true);
    });
    expect(await connectImapMailbox(input, partnerAContext)).toBeNull();
    const [remaining] = await withDbAccessContext(partnerAContext, () => listMailboxConnections(partnerA.id));
    expect(remaining?.status).toBe('disabled');
  });

  runDb('stores IMAP settings only on partner-scoped IMAP rows and never lists the credential', async () => {
    const { partnerB, partnerAContext } = await seedTwoPartners();
    const org = await withSystemDbAccessContext(() => createOrganization({ partnerId: partnerB.id }));
    const values = {
      partnerId: partnerB.id,
      mailboxAddress: 'imap@example.com',
      provider: 'imap',
      status: 'connected',
      eligibleAfter: new Date(),
      imapHost: 'mail.example.com',
      imapUsername: 'imap@example.com',
      imapFolder: 'INBOX',
      imapPasswordEncrypted: 'test-ciphertext',
    };
    const insert = (row: typeof ticketMailboxConnections.$inferInsert) =>
      db.insert(ticketMailboxConnections).values(row);
    for (const invalid of [
      { ...values, imapPasswordEncrypted: null },
      { ...values, orgId: org.id },
      { ...values, provider: 'm365', status: 'disabled' },
    ]) {
      expect((await captureCause(() => withSystemDbAccessContext(() => insert(invalid))))?.code).toBe('23514');
    }
    const crossPartner = await captureCause(() => withDbAccessContext(partnerAContext, () => insert(values)));
    expect(crossPartner?.code).toBe('42501');
    const context = partnerCtx(partnerB.id);
    const [row] = await withDbAccessContext(context, () => insert(values).returning({
      id: ticketMailboxConnections.id,
      generation: ticketMailboxConnections.consentAttemptId,
    }));
    if (!row) throw new Error('insert returned no row');

    expect(await withDbAccessContext(partnerAContext, () => listMailboxConnections(partnerB.id))).toEqual([]);
    const [listed] = await withDbAccessContext(context, () => listMailboxConnections(partnerB.id));
    expect(listed?.provider).toBe('imap');
    expect(listed).not.toHaveProperty('imapPasswordEncrypted');
    const connection = await withDbAccessContext(context, () => getMailboxConnection(row.id, partnerB.id));
    expect(connection?.id).toBe(row.id);
    expect(connection).not.toHaveProperty('imapPasswordEncrypted');
    // #10952 review item 8: the poller ships with this feature, so a connected
    // IMAP row counts toward the inbound-email card's connected-mailbox count
    // (it was excluded while the poller was still unscheduled).
    expect(await withDbAccessContext(context, () => countConnectedMailboxes(partnerB.id))).toBe(1);
    expect(await withDbAccessContext(partnerAContext, () => disableConnection(row.id, partnerB.id))).toBe(false);
    expect(await withDbAccessContext(context, () => disableConnection(row.id, partnerB.id))).toBe(true);
    const [disabled] = await withDbAccessContext(context, () =>
      db.select({
        generation: ticketMailboxConnections.consentAttemptId,
        password: ticketMailboxConnections.imapPasswordEncrypted,
        status: ticketMailboxConnections.status,
      }).from(ticketMailboxConnections).where(eq(ticketMailboxConnections.id, row.id)),
    );
    expect(disabled).toMatchObject({ password: null, status: 'disabled' });
    expect(disabled?.generation).not.toBe(row.generation);
  });

  // Non-vacuity guard: if the code-under-test pool is ever a BYPASSRLS role
  // (e.g. a worktree missing its .env.test symlink), every forge assertion
  // below passes even with broken policies. Fail loudly here first.
  runDb('code-under-test runs as a non-BYPASSRLS role (guards against vacuous RLS)', async () => {
    const { partnerAContext } = await seedTwoPartners();
    const rows = await withDbAccessContext(partnerAContext, () =>
      db.execute(sql`SELECT current_user AS who, rolbypassrls
                     FROM pg_roles WHERE rolname = current_user`)
    );
    const row = (rows as unknown as Array<{ who: string; rolbypassrls: boolean }>)[0];
    expect(row?.who).toBe('breeze_app');
    expect(row?.rolbypassrls).toBe(false);
  });

  runDb('allows a legitimate partner-A ticket mailbox connection insert and read', async () => {
    const { partnerA, partnerAContext } = await seedTwoPartners();

    const [row] = await withDbAccessContext(partnerAContext, () =>
      db
        .insert(ticketMailboxConnections)
        .values({
          partnerId: partnerA.id,
          mailboxAddress: 'support@a.com',
        })
        .returning({ id: ticketMailboxConnections.id })
    );

    expect(row?.id).toBeDefined();
    if (!row) throw new Error('insert returned no row');

    const rows = await withDbAccessContext(partnerAContext, () =>
      db
        .select({ id: ticketMailboxConnections.id })
        .from(ticketMailboxConnections)
        .where(eq(ticketMailboxConnections.id, row.id))
    );

    expect(rows).toHaveLength(1);
  });

  runDb('hides a partner-B ticket mailbox connection from partner-A SELECT', async () => {
    const { partnerB, partnerAContext } = await seedTwoPartners();

    const [seeded] = await withSystemDbAccessContext(() =>
      db
        .insert(ticketMailboxConnections)
        .values({
          partnerId: partnerB.id,
          mailboxAddress: 'support@b.com',
        })
        .returning({ id: ticketMailboxConnections.id })
    );
    expect(seeded?.id).toBeDefined();
    if (!seeded) throw new Error('seed insert returned no row');

    const systemProbe = await withSystemDbAccessContext(() =>
      db
        .select({ id: ticketMailboxConnections.id })
        .from(ticketMailboxConnections)
        .where(eq(ticketMailboxConnections.id, seeded.id))
    );
    expect(systemProbe).toHaveLength(1);

    const rows = await withDbAccessContext(partnerAContext, () =>
      db
        .select({ id: ticketMailboxConnections.id })
        .from(ticketMailboxConnections)
        .where(eq(ticketMailboxConnections.id, seeded.id))
    );

    expect(rows).toEqual([]);
  });

  runDb('rejects a forged cross-partner ticket mailbox connection insert', async () => {
    const { partnerB, partnerAContext } = await seedTwoPartners();

    const cause = await captureCause(() =>
      withDbAccessContext(partnerAContext, () =>
        db.insert(ticketMailboxConnections).values({
          partnerId: partnerB.id,
          mailboxAddress: 'support@b.com',
        })
      )
    );

    expect(cause?.code).toBe('42501');
    expect(cause?.message).toMatch(/row-level security/i);
    expect(cause?.message).toMatch(
      /new row violates row-level security policy for table "ticket_mailbox_connections"/
    );
  });
});

describe('ticket_mailbox_connections: mailbox administration for an organization that is not active', () => {
  // A member with access to every organization carries only the active and
  // trial organizations in its organization list. Mailbox administration runs
  // in the caller's context, and the poll worker keeps polling a connected
  // Gmail mailbox whatever its organization's status, so such a member must
  // still be able to list and disable it.
  async function seedSuspendedOrgMailbox() {
    return withSystemDbAccessContext(async () => {
      const partner = await createPartner();
      const activeOrg = await createOrganization({ partnerId: partner.id, status: 'active' });
      const suspendedOrg = await createOrganization({ partnerId: partner.id, status: 'suspended' });
      const [conn] = await db.insert(ticketMailboxConnections).values({
        partnerId: partner.id,
        provider: 'gmail',
        orgId: suspendedOrg.id,
        googleAccountSub: `sub-${suspendedOrg.id}`,
        mailboxAddress: 'help@suspended.example',
        status: 'connected',
        historyId: '42',
        eligibleAfter: new Date(),
      }).returning({ id: ticketMailboxConnections.id });
      const allOrgMember: DbAccessContext = {
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [activeOrg.id],
        accessiblePartnerIds: [partner.id],
        userId: null,
      };
      return { partnerId: partner.id, connId: conn!.id, allOrgMember };
    });
  }

  runDb('an all-organization member lists, counts and disables a Gmail mailbox of a suspended organization', async () => {
    const { partnerId, connId, allOrgMember } = await seedSuspendedOrgMailbox();

    const listed = await withDbAccessContext(allOrgMember, () => listMailboxConnections(partnerId));
    expect(listed.map((c) => c.id)).toContain(connId);

    const connected = await withDbAccessContext(allOrgMember, () => countConnectedMailboxes(partnerId));
    expect(connected).toBe(1);

    const disabled = await withDbAccessContext(allOrgMember, () => disableConnection(connId, partnerId));
    expect(disabled).toBe(true);

    const [after] = await withSystemDbAccessContext(() =>
      db.select({ status: ticketMailboxConnections.status })
        .from(ticketMailboxConnections)
        .where(eq(ticketMailboxConnections.id, connId))
    );
    expect(after?.status).toBe('disabled');
  });
});
