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
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  db,
  withDbAccessContext,
  withSystemDbAccessContext,
  type DbAccessContext,
} from '../../db';
import { ticketMailboxConnections } from '../../db/schema/ticketMailbox';
import { createOrganization, createPartner } from './db-utils';
import {
  countConnectedMailboxes,
  disableConnection,
  listMailboxConnections,
} from '../../services/ticketMailbox/connectionService';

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
