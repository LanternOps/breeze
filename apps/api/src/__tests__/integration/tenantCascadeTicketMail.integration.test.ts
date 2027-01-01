/**
 * Erasing an organization also deletes the mail of its tickets.
 *
 * `ticket_email_inbound` holds the whole message and has no org_id: a row belongs
 * to an organization only through its ticket (ON DELETE SET NULL), or through the
 * message ids it carries. Both are gone once the tickets are, so these tests stop
 * the erasure at its steps and look at what a repeat could still find.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { executeOrgMerge } from '../../services/orgMerge';
import { __tenantCascadeTestHooks, cascadeDeleteOrg, topologicalCascadeOrder } from '../../services/tenantCascade';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 120_000;

const rows = async <T>(q: SQL): Promise<T[]> => (await getTestDb().execute(q)) as unknown as T[];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface World { partnerId: string; orgId: string; otherOrgId: string; userId: string }

async function world(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const other = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id });
  return { partnerId: partner.id, orgId: org.id, otherOrgId: other.id, userId: user.id };
}

async function ticket(w: World, orgId = w.orgId, over: { threadKey?: string; messageId?: string; number?: string } = {}): Promise<string> {
  const [row] = await rows<{ id: string }>(sql`
    INSERT INTO tickets (org_id, partner_id, subject, source, priority, ticket_number, internal_number, email_thread_key, email_message_id)
    VALUES (${orgId}::uuid, ${w.partnerId}::uuid, 'Printer broken', 'email', 'normal', ${randomUUID().slice(0, 10)},
            ${over.number ?? null}, ${over.threadKey ?? null}, ${over.messageId ?? null})
    RETURNING id`);
  return row!.id;
}

interface Mail {
  ticketId?: string | null; partnerId?: string | null; status?: string;
  messageId?: string; inReplyTo?: string; references?: string; subject?: string; from?: string;
}

/** One stored message. Its text is unique, so a row is found again whatever happened to its link. */
const insertMail = (w: World, m: Mail) => sql`
  INSERT INTO ticket_email_inbound
    (partner_id, provider, provider_message_id, from_address, subject, message_id, in_reply_to, "references", parse_status, ticket_id, raw)
  VALUES (${m.partnerId === undefined ? w.partnerId : m.partnerId}::uuid, 'mailgun', ${randomUUID()}, ${m.from ?? 'jane@customer.test'},
    ${m.subject ?? 'Printer broken'}, ${m.messageId ?? `<${randomUUID()}@customer.test>`}, ${m.inReplyTo ?? null}, ${m.references ?? null},
    ${m.status ?? (m.ticketId ? 'matched' : 'quarantined')}, ${m.ticketId ?? null}::uuid, ${JSON.stringify({ 'body-plain': 'private words' })}::jsonb)
  RETURNING id`;
const mail = async (w: World, m: Mail): Promise<string> => (await rows<{ id: string }>(insertMail(w, m)))[0]!.id;

async function waiting(w: World, email: Record<string, unknown>, over: { partnerId?: string; connectionId?: string } = {}): Promise<string> {
  const generation = over.connectionId ? JSON.stringify({ connectionId: over.connectionId, partnerId: w.partnerId, provider: 'gmail' }) : null;
  const [row] = await rows<{ id: string }>(sql`
    INSERT INTO ticket_email_intake (partner_id, provider, provider_message_id, dedupe_key, email, mailbox_generation)
    VALUES (${over.partnerId ?? w.partnerId}::uuid, 'mailgun', ${randomUUID()}, ${randomUUID()},
      ${JSON.stringify({ from: 'jane@customer.test', subject: 'Printer broken', text: 'private words', ...email })}::jsonb, ${generation}::jsonb)
    RETURNING id`);
  return row!.id;
}

async function ledger(w: World, orgId: string, ticketId: string, messageId: string): Promise<void> {
  await rows(sql`
    INSERT INTO ticket_email_links (ticket_id, org_id, partner_id, message_id, origin, visibility)
    VALUES (${ticketId}::uuid, ${orgId}::uuid, ${w.partnerId}::uuid, ${messageId}, 'addin_link', 'public')`);
}

const mailLeft = async (): Promise<string[]> => (await rows<{ id: string }>(sql`SELECT id FROM ticket_email_inbound`)).map((r) => r.id).sort();
const waitingLeft = async (): Promise<string[]> => (await rows<{ id: string }>(sql`SELECT id FROM ticket_email_intake`)).map((r) => r.id).sort();
const erase = (w: World, orgId = w.orgId) => cascadeDeleteOrg(orgId, w.userId);
const orgIsGone = async (orgId: string) => (await rows(sql`SELECT 1 FROM organizations WHERE id = ${orgId}::uuid`)).length === 0;

describe('the mail of an erased organization', () => {
  let w: World;
  beforeEach(async () => { if (process.env.DATABASE_URL) w = await world(); });
  afterEach(() => { delete __tenantCascadeTestHooks.afterTableStep; });

  runDb('goes with its tickets, and no other mail does', async () => {
    const survivor = await ticket(w);
    const tombstone = await ticket(w);
    const deleted = await ticket(w);
    const other = await ticket(w, w.otherOrgId);
    await rows(sql`UPDATE tickets SET merged_into_ticket_id = ${survivor}::uuid, merged_at = now() WHERE id = ${tombstone}::uuid`);
    await rows(sql`UPDATE tickets SET deleted_at = now() WHERE id = ${deleted}::uuid`);
    for (const ticketId of [survivor, survivor, tombstone, deleted]) await mail(w, { ticketId });
    const kept = [
      await mail(w, { ticketId: other }),
      await mail(w, { ticketId: null }),
      await mail(w, { ticketId: null, partnerId: null, status: 'ignored' }),
    // On no ticket, and it refers to none.
      await mail(w, { ticketId: null, status: 'matched' }),
    ].sort();

    const stats = await erase(w);

    expect(await mailLeft()).toEqual(kept);
    expect(stats.tablesDeleted.ticket_email_inbound).toBe(4);
    const [done] = await rows<{ details: { tablesDeleted: Record<string, number> } }>(sql`
      SELECT details FROM audit_logs WHERE resource_id = ${w.orgId}::uuid AND action = 'tenant.erasure.completed'`);
    expect(done!.details.tablesDeleted.ticket_email_inbound).toBe(4);
  }, TIMEOUT);

  runDb('is never without its link after any step of the erasure', async () => {
    const first = await ticket(w);
    await ledger(w, w.orgId, first, '<linked@customer.test>');
    const filed = [await mail(w, { ticketId: first }), await mail(w, { ticketId: await ticket(w) })];
    await mail(w, { references: `<ticket-${first}@tickets.breeze.test>` });
    await mail(w, { inReplyTo: '<linked@customer.test>' });
    const lost: string[] = [];
    let steps = 0;
    __tenantCascadeTestHooks.afterTableStep = async (table) => {
      steps += 1;
      const orphans = await rows(sql`
        SELECT 1 FROM ticket_email_inbound WHERE ticket_id IS NULL AND id = ANY(ARRAY[${sql.join(filed.map((id) => sql`${id}`), sql`, `)}]::uuid[])`);
      if (orphans.length > 0) lost.push(`${table}: ticket`);
      const open = await rows(sql`
        SELECT 1 FROM ticket_email_inbound i WHERE i.in_reply_to = '<linked@customer.test>'
           AND NOT EXISTS (SELECT 1 FROM ticket_email_links l WHERE l.message_id = i.in_reply_to)`);
      if (open.length > 0) lost.push(`${table}: message id`);
      const unnamed = await rows(sql`
        SELECT 1 FROM ticket_email_inbound i WHERE i."references" = ${`<ticket-${first}@tickets.breeze.test>`}
           AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.id = ${first}::uuid)`);
      if (unnamed.length > 0) lost.push(`${table}: ticket id`);
    };

    await erase(w);

    expect(steps).toBe((await withSystemDbAccessContext(() => topologicalCascadeOrder())).length);
    expect(lost).toEqual([]);
    expect(await mailLeft()).toEqual([]);
  }, TIMEOUT);

  const connection = async (orgId: string) => (await rows<{ id: string }>(sql`
    INSERT INTO ticket_mailbox_connections (partner_id, provider, org_id, google_account_sub, mailbox_address, status, eligible_after)
    VALUES (${w.partnerId}::uuid, 'gmail', ${orgId}::uuid, ${randomUUID()}, ${`${randomUUID()}@support.test`}, 'connected', now()) RETURNING id`))[0]!.id;

  describe('when the erasure stops and is run again', () => {
    async function seed(): Promise<{ kept: string[]; keptWaiting: string[] }> {
      const first = await ticket(w);
      const other = await ticket(w, w.otherOrgId);
      await ledger(w, w.orgId, first, '<linked@customer.test>');
      await mail(w, { ticketId: first });
      await mail(w, { references: `<ticket-${first}@tickets.breeze.test>` });
      await mail(w, { inReplyTo: '<linked@customer.test>' });
      await waiting(w, { inReplyTo: '<linked@customer.test>' });
      await waiting(w, {}, { connectionId: await connection(w.orgId) });
      return {
        kept: [await mail(w, { ticketId: other }), await mail(w, {})].sort(),
        keptWaiting: [await waiting(w, {})],
      };
    }

    runDb.each(['the first', 'ticket_email_links', 'ticket_mailbox_connections', 'before tickets', 'tickets', 'before organizations'])(
      'after the step %s', async (where) => {
        const order = await withSystemDbAccessContext(() => topologicalCascadeOrder());
        const at = where === 'before tickets' ? order[order.indexOf('tickets') - 1]!
          : where === 'before organizations' ? order[order.indexOf('organizations') - 1]!
            : where === 'the first' ? order[0]! : where;
        const { kept, keptWaiting } = await seed();
        let stopped = false;
        __tenantCascadeTestHooks.afterTableStep = async (table) => {
          if (table === at && !stopped) { stopped = true; throw new Error('the worker stopped here'); }
        };

        await expect(erase(w)).rejects.toThrow('the worker stopped here');
        expect(stopped).toBe(true);
        expect(await orgIsGone(w.orgId)).toBe(false);
        await erase(w);

        expect(await orgIsGone(w.orgId)).toBe(true);
        expect(await mailLeft()).toEqual(kept);
        expect(await waitingLeft()).toEqual(keptWaiting);
      }, TIMEOUT);

    runDb('inside the step that deletes the tickets: both stay, linked', async () => {
      const id = await ticket(w);
      const kept = await mail(w, { ticketId: id });
      await rows(sql`CREATE OR REPLACE FUNCTION test_refuse_ticket_delete() RETURNS trigger LANGUAGE plpgsql AS
        $fn$ BEGIN RAISE EXCEPTION 'forced ticket delete failure'; END $fn$`);
      await rows(sql`CREATE TRIGGER test_refuse_ticket_delete BEFORE DELETE ON tickets FOR EACH ROW EXECUTE FUNCTION test_refuse_ticket_delete()`);
      try {
        await expect(erase(w)).rejects.toThrow(/delete from "?tickets/i);
      } finally {
        await rows(sql`DROP TRIGGER test_refuse_ticket_delete ON tickets`);
        await rows(sql`DROP FUNCTION test_refuse_ticket_delete()`);
      }
      expect(await rows(sql`SELECT id, ticket_id FROM ticket_email_inbound`)).toEqual([{ id: kept, ticket_id: id }]);

      await erase(w);
      expect(await mailLeft()).toEqual([]);
    }, TIMEOUT);
  });

  describe('that never became a ticket', () => {
    runDb('goes when a message id in it names a ticket of the organization', async () => {
      const anchored = await ticket(w);
      const threaded = await ticket(w, w.orgId, { threadKey: '<thread@customer.test>', messageId: '<original@customer.test>' });
      // As some senders write them, without the brackets.
      await ticket(w, w.orgId, { threadKey: 'bare-thread@customer.test', messageId: 'bare-original@customer.test' });
      await ledger(w, w.orgId, anchored, '<linked@customer.test>');
      // Another partner has the same messages: a customer wrote to both.
      const stranger = await world();
      await ledger(stranger, stranger.orgId, await ticket(stranger, stranger.orgId, {
        threadKey: '<thread@customer.test>', messageId: '<original@customer.test>',
      }), '<linked@customer.test>');
      for (const m of [
        { references: `<older@customer.test> <ticket-${anchored}@tickets.breeze.test>` },
        { inReplyTo: `<ticket-${anchored}-${randomUUID()}@tickets.breeze.test>` },
        // Breeze's own notification that came back.
        { messageId: `<ticket-${threaded}-${randomUUID()}@tickets.breeze.test>`, status: 'ignored' },
        { inReplyTo: '<thread@customer.test>', status: 'failed' },
        { references: '<original@customer.test>' },
        { messageId: '<linked@customer.test>' },
        { messageId: 'linked@customer.test', status: 'skipped' },
        { inReplyTo: '<bare-thread@customer.test>' },
        { inReplyTo: '<bare-original@customer.test>' },
      ]) await mail(w, m);
      for (const email of [
        { references: ['<older@customer.test>', `<ticket-${anchored}@tickets.breeze.test>`] },
        { inReplyTo: '<thread@customer.test>' },
        { messageId: '<linked@customer.test>' },
        { inReplyTo: '<original@customer.test>' },
        { inReplyTo: '<thread@customer.test>', references: '<older@customer.test>' },
        { inReplyTo: '<thread@customer.test>', references: null },
      ]) await waiting(w, email);

      const stats = await erase(w);

      expect(await mailLeft()).toEqual([]);
      expect(await waitingLeft()).toEqual([]);
      expect(stats.tablesDeleted).toMatchObject({ ticket_email_inbound: 9, ticket_email_intake: 6 });
    }, TIMEOUT);

    runDb('goes when it answers a message that was filed by hand, and stays when that is on another ticket', async () => {
      // The conversion of a review queue row links the message and records its id nowhere else.
      await mail(w, { ticketId: await ticket(w), status: 'created', messageId: '<converted@customer.test>' });
      await mail(w, { inReplyTo: '<converted@customer.test>' });
      await waiting(w, { references: ['<converted@customer.test>'] });
      const stranger = await world();
      const kept = [
        await mail(w, { ticketId: await ticket(w, w.otherOrgId), status: 'created', messageId: '<theirs@customer.test>' }),
        await mail(w, { inReplyTo: '<theirs@customer.test>' }),
        await mail(w, { references: '<converted@customer.test> <theirs@customer.test>' }),
        // The same message, filed by another partner that got it too.
        await mail(stranger, { ticketId: await ticket(stranger), status: 'created', messageId: '<converted@customer.test>' }),
      ].sort();

      await erase(w);

      expect(await mailLeft()).toEqual(kept);
      expect(await waitingLeft()).toEqual([]);
    }, TIMEOUT);

    runDb('stays when only its sender, its subject or an ambiguous reference points there, or it is on another ticket', async () => {
      const own = await ticket(w, w.orgId, { number: 'T-2026-0001', threadKey: '<thread@customer.test>' });
      const other = await ticket(w, w.otherOrgId, { threadKey: '<other@customer.test>' });
      const stranger = await world();
      await rows(sql`
        INSERT INTO customer_email_domains (partner_id, org_id, domain) VALUES (${w.partnerId}::uuid, ${w.orgId}::uuid, 'customer.test')`);
      await rows(sql`
        INSERT INTO portal_users (org_id, email, name, browser_access) VALUES (${w.orgId}::uuid, 'jane@customer.test', 'Jane', 'granted')`);
      const messages: Array<Mail & { why: string }> = [
        { why: 'sender', from: 'jane@customer.test' },
        { why: 'ticket number in the subject', subject: 'Re: [T-2026-0001] Printer broken' },
        { why: 'names another organization', inReplyTo: '<other@customer.test>' },
        { why: 'names two organizations', references: `<thread@customer.test> <ticket-${other}@tickets.breeze.test>` },
        { why: 'an id inside a longer word', references: `<x-ticket-${own}@tickets.breeze.test>` },
        { why: 'is on a ticket of another organization', ticketId: other, inReplyTo: '<thread@customer.test>' },
        { why: 'another partner', partnerId: stranger.partnerId, inReplyTo: '<thread@customer.test>' },
      ];
      const kept: string[] = [];
      for (const m of messages) kept.push(await mail(w, m));
      const keptWaiting = [
        await waiting(w, {}),
        await waiting(w, { subject: 'Re: [T-2026-0001] Printer broken' }),
        await waiting(w, { references: ['<thread@customer.test>', '<other@customer.test>'] }),
        await waiting(w, { inReplyTo: '<thread@customer.test>' }, { partnerId: stranger.partnerId }),
      ];

      await erase(w);

      expect(await mailLeft()).toEqual(kept.sort());
      expect(await waitingLeft()).toEqual(keptWaiting.sort());
    }, TIMEOUT);

    runDb('goes when it waits for a mailbox that is erased with the organization', async () => {
      await waiting(w, {}, { connectionId: await connection(w.orgId) });
      const kept = await waiting(w, {}, { connectionId: await connection(w.otherOrgId) });

      await erase(w);

      expect(await waitingLeft()).toEqual([kept]);
    }, TIMEOUT);
  });

  describe('that is being filed while the tickets are deleted', () => {
    /** Runs `work` in a transaction that is still open when the step on `tickets` begins. */
    function during(work: (tx: { execute: (q: SQL) => Promise<unknown> }) => Promise<void>): { done: () => Promise<void> } {
      let running: Promise<void> | null = null;
      __tenantCascadeTestHooks.afterTableStep = async (table) => {
        const order = await withSystemDbAccessContext(() => topologicalCascadeOrder());
        if (running || table !== order[order.indexOf('tickets') - 1]) return;
        let begun!: () => void;
        const isOpen = new Promise<void>((resolve) => { begun = resolve; });
        running = getTestDb().transaction(async (tx) => {
          await work({ execute: async (q) => { const r = await tx.execute(q); begun(); return r; } });
        });
        await isOpen;
      };
      return { done: async () => { expect(running).not.toBeNull(); await running; } };
    }

    /** Until the erasure waits for a lock, which shows that it has met the open transaction. */
    async function waitUntilBlocked(): Promise<void> {
      for (let i = 0; i < 400; i += 1) {
        const [row] = await rows<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~* '(tickets|organizations|ticket_email)'`);
        if (row!.n > 0) return;
        await pause(25);
      }
      throw new Error('the erasure never waited for the open transaction');
    }

    runDb('goes as well, on a ticket that exists', async () => {
      const id = await ticket(w);
      const filing = during(async (tx) => { await tx.execute(insertMail(w, { ticketId: id })); await waitUntilBlocked(); });
      await erase(w);
      await filing.done();
      expect(await mailLeft()).toEqual([]);
    }, TIMEOUT);

    runDb('goes as well, on no ticket, when it is stored while the step waits for the tickets', async () => {
      const id = await ticket(w);
      const filing = during(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM tickets WHERE id = ${id}::uuid FOR UPDATE`);
        await waitUntilBlocked();
        // Through other connections: both are committed while the step still waits.
        await mail(w, { inReplyTo: `<ticket-${id}@tickets.breeze.test>` });
        await waiting(w, { inReplyTo: `<ticket-${id}@tickets.breeze.test>` });
      });
      await erase(w);
      await filing.done();
      expect(await mailLeft()).toEqual([]);
      expect(await waitingLeft()).toEqual([]);
    }, TIMEOUT);

    runDb('makes nobody lose a deadlock: a worker that holds the ticket and then writes a row of the organization', async () => {
      const warn = vi.spyOn(console, 'warn');
      const id = await ticket(w);
      const filing = during(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM tickets WHERE id = ${id}::uuid FOR UPDATE`);
        await waitUntilBlocked();
        await tx.execute(sql`
          INSERT INTO ticket_email_links (ticket_id, org_id, partner_id, message_id, origin, visibility)
          VALUES (${id}::uuid, ${w.orgId}::uuid, ${w.partnerId}::uuid, '<late@customer.test>', 'addin_link', 'public')`);
        await tx.execute(insertMail(w, { ticketId: id }));
      });
      try {
        await erase(w);
        await filing.done();
        expect(warn.mock.calls.filter(([line]) => String(line).includes('transient lock error'))).toEqual([]);
      } finally {
        warn.mockRestore();
      }
      expect(await mailLeft()).toEqual([]);
    }, TIMEOUT);

    runDb('goes as well, on a ticket it makes', async () => {
      const filing = during(async (tx) => {
        const id = randomUUID();
        await tx.execute(sql`
          INSERT INTO tickets (id, org_id, partner_id, subject, source, priority, ticket_number)
          VALUES (${id}::uuid, ${w.orgId}::uuid, ${w.partnerId}::uuid, 'New', 'email', 'normal', ${randomUUID().slice(0, 10)})`);
        await tx.execute(insertMail(w, { ticketId: id }));
        await waitUntilBlocked();
      });
      await erase(w);
      await filing.done();
      expect(await mailLeft()).toEqual([]);
      expect(await orgIsGone(w.orgId)).toBe(true);
    }, TIMEOUT);

    runDb('does not stop the erasure: a worker that holds the waiting row and then needs the ticket', async () => {
      const id = await ticket(w);
      const filing = during(async (tx) => {
        // Arrives now, so no earlier step has deleted it.
        const row = await waiting(w, { references: [`<ticket-${id}@tickets.breeze.test>`] });
        await tx.execute(sql`SELECT 1 FROM ticket_email_intake WHERE id = ${row}::uuid FOR UPDATE`);
        await waitUntilBlocked();
        await tx.execute(sql`SELECT 1 FROM tickets WHERE id = ${id}::uuid FOR UPDATE`);
        await tx.execute(insertMail(w, { ticketId: id }));
        await tx.execute(sql`DELETE FROM ticket_email_intake WHERE id = ${row}::uuid`);
      });
      await erase(w);
      await filing.done();
      expect(await mailLeft()).toEqual([]);
      expect(await waitingLeft()).toEqual([]);
    }, TIMEOUT);
  });

  runDb('goes with the tickets when the organization is merged, and stays when the empty one is erased', async () => {
    const id = await ticket(w);
    const filed = await mail(w, { ticketId: id });
    const unfiled = await mail(w, { references: `<ticket-${id}@tickets.breeze.test>` });
    await rows(sql`UPDATE users SET is_platform_admin = true WHERE id = ${w.userId}::uuid`);

    await executeOrgMerge({ loserOrgId: w.orgId, survivorOrgId: w.otherOrgId, partnerId: w.partnerId, performedBy: w.userId });
    await erase(w);

    expect(await rows(sql`
      SELECT i.id, t.org_id FROM ticket_email_inbound i JOIN tickets t ON t.id = i.ticket_id`)).toEqual([{ id: filed, org_id: w.otherOrgId }]);
    expect(await mailLeft()).toEqual([filed, unfiled].sort());

    await erase(w, w.otherOrgId);
    expect(await mailLeft()).toEqual([]);
  }, TIMEOUT);
});
