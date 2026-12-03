/**
 * ticket_drafts outcome columns + ticket_comments.source_draft_id
 * (#4176 W01, #12384) — constraints, delete-path survival, backfill.
 *
 * Migration under test: 2027-02-05-100000-ticket-draft-outcomes.sql.
 * Constraint cases on ticket_drafts run through the real breeze_app role
 * (RLS on); seeding and assertions on other tables use the privileged handle.
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { organizations, partners, ticketDrafts, tickets, users } from '../../db/schema';
import { createOrganization, createPartner, createUser } from './db-utils';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { executeOrgMerge } from '../../services/orgMerge';
import { mergeTickets } from '../../services/ticketMerge';
import { moveTicketOrg, type TicketActor } from '../../services/ticketService';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { replayMigration } from './replayMigration';

const MIGRATION = '2027-02-05-100000-ticket-draft-outcomes.sql';
const T = 60_000;
const uniqueSuffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const sys = <R>(fn: () => Promise<R>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const seededPartnerIds: string[] = [];
const seededOrgIds: string[] = [];

const admin = () => getTestDb() as any;
const q = async <R>(query: ReturnType<typeof sql>): Promise<R[]> => (await admin().execute(query)) as unknown as R[];

async function insertTicket(orgId: string, partnerId: string): Promise<string> {
  const rows = await q<{ id: string }>(sql`
    INSERT INTO tickets (org_id, partner_id, subject, source, priority, ticket_number, internal_number)
    VALUES (${orgId}::uuid, ${partnerId}::uuid, 'draft outcomes', 'api', 'normal',
            ${`TDO-${crypto.randomUUID().slice(0, 8)}`}, ${uniqueInternalNumber()})
    RETURNING id`);
  return rows[0]!.id;
}

async function insertComment(ticketId: string, sourceDraftId: string | null): Promise<string> {
  const rows = await q<{ id: string }>(sql`
    INSERT INTO ticket_comments (ticket_id, content, source_draft_id)
    VALUES (${ticketId}::uuid, 'sent reply', ${sourceDraftId}::uuid) RETURNING id`);
  return rows[0]!.id;
}

/** A partner with two orgs, a user, one ticket with a sent (consumed) draft and its comment. */
async function seedSent() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const sibling = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: null, email: `tdo-${uniqueSuffix()}@example.test` });
  seededPartnerIds.push(partner.id);
  seededOrgIds.push(org.id, sibling.id);

  const ticketId = await insertTicket(org.id, partner.id);
  const [draft] = await admin().insert(ticketDrafts).values({
    ticketId, orgId: org.id, kind: 'reply', content: 'sent draft',
    state: 'consumed', consumedBy: user.id, consumedAt: new Date(),
    outcome: 'sent_unedited', outcomeBy: user.id, outcomeAt: new Date(),
  }).returning();
  const commentId = await insertComment(ticketId, draft.id);
  const actor: TicketActor = { kind: 'user', userId: user.id, name: 'Outcome Tech' };
  const partnerCtx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id, sibling.id], accessiblePartnerIds: [partner.id],
    currentPartnerId: partner.id, userId: user.id,
  };
  return { partner, org, sibling, user, ticketId, draft, commentId, actor, partnerCtx };
}

/** postgres.js surfaces the real constraint error on `.cause`. Undefined = the call succeeded. */
async function captureDbErrorCause(
  fn: () => Promise<unknown>,
): Promise<{ code?: string; message?: string } | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { cause?: { code?: string; message?: string } } | undefined)?.cause;
  }
}

afterAll(async () => {
  if (seededPartnerIds.length === 0) return;
  const a = admin();
  const orgList = sql.join(seededOrgIds.map((id) => sql`${id}`), sql`, `);
  const partnerList = sql.join(seededPartnerIds.map((id) => sql`${id}`), sql`, `);
  // FK order: ticket_comments -> ticket_drafts -> tickets -> orgs -> users -> partners.
  await a.execute(sql`DELETE FROM ticket_comments WHERE ticket_id IN (SELECT id FROM tickets WHERE org_id IN (${orgList}))`);
  await a.delete(ticketDrafts).where(sql`${ticketDrafts.orgId} IN (${orgList})`);
  await a.execute(sql`UPDATE tickets SET merged_into_ticket_id = NULL WHERE org_id IN (${orgList})`);
  await a.delete(tickets).where(sql`${tickets.orgId} IN (${orgList})`);
  await a.delete(organizations).where(sql`${organizations.id} IN (${orgList})`);
  await a.delete(users).where(sql`${users.partnerId} IN (${partnerList})`);
  await a.delete(partners).where(sql`${partners.id} IN (${partnerList})`);
});

describe('ticket_drafts outcome constraints (breeze_app, org context)', () => {
  async function seedOrgCtx() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const user = await createUser({ partnerId: partner.id, orgId: null, email: `tdo-c-${uniqueSuffix()}@example.test` });
    seededPartnerIds.push(partner.id);
    seededOrgIds.push(org.id);
    const ticketId = await insertTicket(org.id, partner.id);
    const ctx: DbAccessContext = {
      scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: null,
    };
    const insert = (values: Record<string, unknown>) =>
      captureDbErrorCause(() =>
        withDbAccessContext(ctx, () =>
          db.insert(ticketDrafts).values({ ticketId, orgId: org.id, kind: 'reply', content: 'x', ...values } as any)));
    return { user, insert };
  }

  it('rejects a reply_class on a non-reply draft and an unknown class (23514)', async () => {
    const { insert } = await seedOrgCtx();
    const onNote = await insert({ kind: 'resolution_note', replyClass: 'info_request' });
    expect(onNote?.code).toBe('23514');
    expect(onNote?.message).toMatch(/ticket_drafts_reply_class_chk/);

    const unknown = await insert({ replyClass: 'apology' });
    expect(unknown?.code).toBe('23514');
    expect(unknown?.message).toMatch(/ticket_drafts_reply_class_chk/);

    // Control: a known class on a reply draft inserts.
    expect(await insert({ replyClass: 'info_request' })).toBeUndefined();
  }, T);

  it('rejects an outcome that disagrees with state (23514)', async () => {
    const { insert } = await seedOrgCtx();
    const cause = await insert({ state: 'active', outcome: 'discarded' });
    expect(cause?.code).toBe('23514');
    expect(cause?.message).toMatch(/ticket_drafts_outcome_state_chk/);
  }, T);

  it('rejects edit_similarity unless the row is sent_edited and within [0,1] (23514)', async () => {
    const { insert, user } = await seedOrgCtx();
    const consumed = { state: 'consumed', consumedBy: user.id, consumedAt: new Date(), outcomeAt: new Date() };

    const onUnedited = await insert({ ...consumed, outcome: 'sent_unedited', editSimilarity: 0.5 });
    expect(onUnedited?.code).toBe('23514');
    expect(onUnedited?.message).toMatch(/ticket_drafts_edit_similarity_chk/);

    const outOfRange = await insert({ ...consumed, outcome: 'sent_edited', editSimilarity: 1.5 });
    expect(outOfRange?.code).toBe('23514');
    expect(outOfRange?.message).toMatch(/ticket_drafts_edit_similarity_chk/);

    // Control: sent_edited with 0.5 inserts.
    expect(await insert({ ...consumed, outcome: 'sent_edited', editSimilarity: 0.5 })).toBeUndefined();
  }, T);

  it('rejects a second comment pointing at the same source draft (23505)', async () => {
    const s = await seedSent();
    let err: any;
    try {
      await insertComment(s.ticketId, s.draft.id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    const cause = err?.cause ?? err;
    expect(cause?.code).toBe('23505');
    expect(`${cause?.message} ${cause?.constraint_name ?? ''}`).toMatch(/ticket_comments_source_draft_uq/);
  }, T);
});

describe('source_draft_id survives every draft delete path', () => {
  it('cascadeDeleteOrg erases the org with no FK error', async () => {
    const s = await seedSent();
    const stats = await cascadeDeleteOrg(s.org.id, s.user.id);
    expect(stats.tablesDeleted.organizations).toBe(1);
    const left = await admin().select({ id: ticketDrafts.id }).from(ticketDrafts).where(eq(ticketDrafts.orgId, s.org.id));
    expect(left).toHaveLength(0);
  }, T);

  it('executeOrgMerge keeps the comment and nulls its source_draft_id', async () => {
    const prior = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      const s = await seedSent();
      const result = await executeOrgMerge({
        loserOrgId: s.org.id,
        survivorOrgId: s.sibling.id,
        partnerId: s.partner.id,
        performedBy: s.user.id,
        performedByEmail: s.user.email,
      });
      expect(result).toBeDefined();
      const comment = await q<{ source_draft_id: string | null }>(sql`SELECT source_draft_id FROM ticket_comments WHERE id = ${s.commentId}::uuid`);
      expect(comment).toHaveLength(1);
      expect(comment[0]!.source_draft_id).toBeNull();
      const draft = await admin().select({ id: ticketDrafts.id }).from(ticketDrafts).where(eq(ticketDrafts.id, s.draft.id));
      expect(draft).toHaveLength(0);
    } finally {
      if (prior === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = prior;
    }
  }, T);

  it('mergeTickets deletes the source draft and nulls the moved comment pointer', async () => {
    const s = await seedSent();
    const into = await insertTicket(s.org.id, s.partner.id);
    await withDbAccessContext(s.partnerCtx, () =>
      mergeTickets({ sourceTicketId: s.ticketId, intoTicketId: into, notifyRequester: false }, s.actor));
    const draft = await admin().select({ id: ticketDrafts.id }).from(ticketDrafts).where(eq(ticketDrafts.id, s.draft.id));
    expect(draft).toHaveLength(0);
    const comment = await q<{ source_draft_id: string | null }>(sql`
      SELECT source_draft_id FROM ticket_comments WHERE id = ${s.commentId}::uuid`);
    expect(comment).toHaveLength(1);
    expect(comment[0]!.source_draft_id).toBeNull();
  }, T);

  it('moveTicketOrg deletes the draft and nulls the comment pointer', async () => {
    const s = await seedSent();
    await sys(() => moveTicketOrg(s.ticketId, s.sibling.id, s.actor));
    const moved = await q<{ org_id: string }>(sql`SELECT org_id FROM tickets WHERE id = ${s.ticketId}::uuid`);
    expect(moved[0]!.org_id).toBe(s.sibling.id);
    const draft = await admin().select({ id: ticketDrafts.id }).from(ticketDrafts).where(eq(ticketDrafts.id, s.draft.id));
    expect(draft).toHaveLength(0);
    const comment = await q<{ source_draft_id: string | null }>(sql`SELECT source_draft_id FROM ticket_comments WHERE id = ${s.commentId}::uuid`);
    expect(comment).toHaveLength(1);
    expect(comment[0]!.source_draft_id).toBeNull();
  }, T);
});

describe('backfill (replayMigration)', () => {
  it('derives outcomes for discarded and superseded rows only, and is idempotent', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const user = await createUser({ partnerId: partner.id, orgId: null, email: `tdo-b-${uniqueSuffix()}@example.test` });
    seededPartnerIds.push(partner.id);
    seededOrgIds.push(org.id);
    const ticketId = await insertTicket(org.id, partner.id);
    const a = admin();
    const base = { ticketId, orgId: org.id, kind: 'reply', content: 'bf' };
    const successorCreated = new Date('2026-06-01T12:00:00.000Z');

    const [successor] = await a.insert(ticketDrafts).values({
      ...base, state: 'consumed', consumedBy: user.id, consumedAt: new Date(), createdAt: successorCreated,
    }).returning();
    const [discarded] = await a.insert(ticketDrafts).values({ ...base, state: 'discarded' }).returning();
    const [supWith] = await a.insert(ticketDrafts).values({ ...base, state: 'superseded', supersededBy: successor.id }).returning();
    const [supWithout] = await a.insert(ticketDrafts).values({ ...base, state: 'superseded', supersededBy: null }).returning();
    const [consumed] = await a.insert(ticketDrafts).values({
      ...base, state: 'consumed', consumedBy: user.id, consumedAt: new Date(),
    }).returning();
    const ids = [discarded.id, supWith.id, supWithout.id, consumed.id];

    const snapshot = async () => {
      const rows = await q<{ id: string; outcome: string | null; outcome_at: Date | null; reply_class: string | null }>(sql`
        SELECT id, outcome, outcome_at, reply_class FROM ticket_drafts WHERE id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`);
      return new Map(rows.map((r) => [r.id, r]));
    };

    // All four start with a NULL outcome (the pre-migration shape).
    for (const r of (await snapshot()).values()) expect(r.outcome).toBeNull();

    await replayMigration(MIGRATION);
    const first = await snapshot();
    expect(first.get(discarded.id)).toMatchObject({ outcome: 'discarded', outcome_at: null });
    expect(first.get(supWith.id)!.outcome).toBe('superseded');
    expect(new Date(first.get(supWith.id)!.outcome_at as any).toISOString()).toBe(successorCreated.toISOString());
    expect(first.get(supWithout.id)).toMatchObject({ outcome: 'superseded', outcome_at: null });
    expect(first.get(consumed.id)).toMatchObject({ outcome: null, outcome_at: null });
    for (const r of first.values()) expect(r.reply_class).toBeNull();

    await replayMigration(MIGRATION);
    const second = await snapshot();
    expect(second).toEqual(first);
  }, T);
});
