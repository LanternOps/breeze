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
import { changeTicketStatus, discardTicketDraft, moveTicketOrg, sendTicketDraft, type TicketActor } from '../../services/ticketService';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { registerTicketingTools } from '../../services/aiToolsTicketing';
import type { AiTool } from '../../services/aiTools';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { replayMigration } from './replayMigration';
import { splitSqlStatements } from '../../db/autoMigrate';
import { readFile } from 'node:fs/promises';

const MIGRATION = '2027-02-05-100000-ticket-draft-outcomes.sql';
const SOURCE_DRAFT_UQ_MIGRATION = '2027-02-05-100100-ticket-comments-source-draft-uq.sql';
const SOURCE_DRAFT_UQ = 'ticket_comments_source_draft_uq';
const SOURCE_DRAFT_FK_VALIDATE_MIGRATION = '2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql';
const SOURCE_DRAFT_FK = 'ticket_comments_source_draft_fk';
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
  await a.execute(sql`DELETE FROM ticket_outbox WHERE org_id IN (${orgList})`);
  await a.execute(sql`DELETE FROM ai_agent_runs WHERE org_id IN (${orgList})`);
  await a.execute(sql`DELETE FROM ai_agents WHERE partner_id IN (${partnerList})`);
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

describe('ticket_comments_source_draft_uq (CONCURRENTLY, @no-transaction)', () => {
  const indexState = async () =>
    q<{ indisvalid: boolean; indisunique: boolean; indexdef: string }>(sql`
      SELECT i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid) AS indexdef
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.ticket_comments'::regclass AND c.relname = ${SOURCE_DRAFT_UQ}`);

  /** The driver error, unwrapped from drizzle's wrapper when there is one. Undefined = success. */
  const captureErr = async (fn: () => Promise<unknown>): Promise<{ code?: string; message?: string } | undefined> => {
    try {
      await fn();
      return undefined;
    } catch (err) {
      return ((err as { cause?: unknown })?.cause ?? err) as { code?: string; message?: string };
    }
  };

  /** The @no-transaction file, statement by statement, as autoMigrate runs it. */
  const applyIndexFile = async () => {
    const text = await readFile(new URL(`../../../migrations/${SOURCE_DRAFT_UQ_MIGRATION}`, import.meta.url), 'utf8');
    for (const statement of splitSqlStatements(text)) {
      await admin().execute(sql.raw(statement));
    }
  };

  it('exists, is valid and unique, on source_draft_id where it is set', async () => {
    const rows = await indexState();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisvalid).toBe(true);
    expect(rows[0]!.indisunique).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/^CREATE UNIQUE INDEX ticket_comments_source_draft_uq ON public\.ticket_comments USING btree \(source_draft_id\) WHERE \(source_draft_id IS NOT NULL\)$/);
  }, T);

  it('re-runs as a no-op', async () => {
    await applyIndexFile();
    await applyIndexFile();
    const rows = await indexState();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisvalid).toBe(true);
  }, T);

  it('fails loudly when an interrupted build left an INVALID index, and recovers by the documented steps', async () => {
    const s = await seedSent();
    try {
      await admin().execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS public.${SOURCE_DRAFT_UQ}`));
      // A duplicate makes the concurrent build fail part-way, which leaves the
      // index behind INVALID (Postgres does not roll a CONCURRENTLY build back).
      const dupId = await insertComment(s.ticketId, s.draft.id);
      const build = await captureErr(applyIndexFile);
      expect(build?.code).toBe('23505');
      expect((await indexState()).map((r) => r.indisvalid)).toEqual([false]);

      // Re-applying: IF NOT EXISTS accepts the INVALID index, the guard does not.
      const guard = await captureErr(applyIndexFile);
      expect(guard?.message).toMatch(/ticket_comments_source_draft_uq build left an INVALID index/);

      // Recovery: resolve the duplicate, drop the index, re-apply.
      await q(sql`DELETE FROM ticket_comments WHERE id = ${dupId}::uuid`);
      await admin().execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS public.${SOURCE_DRAFT_UQ}`));
      await applyIndexFile();
      expect((await indexState()).map((r) => r.indisvalid)).toEqual([true]);
    } finally {
      // Leave the database as a fresh migrate does, whatever happened above.
      const rows = await indexState();
      if (rows.length !== 1 || !rows[0]!.indisvalid) {
        await q(sql`DELETE FROM ticket_comments WHERE source_draft_id = ${s.draft.id}::uuid AND id <> ${s.commentId}::uuid`);
        await admin().execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS public.${SOURCE_DRAFT_UQ}`));
        await applyIndexFile();
      }
    }
  }, T);
});

describe('ticket_comments_source_draft_fk (added NOT VALID, validated in its own transaction)', () => {
  const fkState = async () =>
    q<{ oid: number; convalidated: boolean; condeferrable: boolean; confdeltype: string; def: string }>(sql`
      SELECT oid::int AS oid, convalidated, condeferrable, confdeltype::text AS confdeltype,
             pg_get_constraintdef(oid) AS def
        FROM pg_constraint
       WHERE conrelid = 'public.ticket_comments'::regclass AND conname = ${SOURCE_DRAFT_FK}`);

  /** Leave the FK as a fresh migrate does, whatever a test did to it. */
  const restoreFk = async () => {
    const rows = await fkState();
    if (rows.length === 0) await replayMigration(MIGRATION);
    if (!(await fkState())[0]?.convalidated) {
      await admin().execute(sql.raw(`ALTER TABLE public.ticket_comments VALIDATE CONSTRAINT ${SOURCE_DRAFT_FK}`));
    }
  };

  it('ends validated after a migrate: single column to ticket_drafts(id), ON DELETE SET NULL, not deferrable', async () => {
    const rows = await fkState();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.convalidated).toBe(true);
    expect(rows[0]!.def).toBe('FOREIGN KEY (source_draft_id) REFERENCES ticket_drafts(id) ON DELETE SET NULL');
    expect(rows[0]!.confdeltype).toBe('n');
    expect(rows[0]!.condeferrable).toBe(false);
  }, T);

  it('re-applying the column migration leaves the validated FK in place (not dropped and re-added)', async () => {
    const before = await fkState();
    expect(before[0]!.convalidated).toBe(true);
    await replayMigration(MIGRATION);
    const after = await fkState();
    expect(after).toHaveLength(1);
    expect(after[0]!.oid).toBe(before[0]!.oid);
    expect(after[0]!.convalidated).toBe(true);
  }, T);

  it('the validate migration turns a NOT VALID FK into a validated one', async () => {
    try {
      const def = (await fkState())[0]!.def;
      await admin().execute(sql.raw(`ALTER TABLE public.ticket_comments DROP CONSTRAINT ${SOURCE_DRAFT_FK}`));
      await admin().execute(sql.raw(`ALTER TABLE public.ticket_comments ADD CONSTRAINT ${SOURCE_DRAFT_FK} ${def} NOT VALID`));
      expect((await fkState()).map((r) => r.convalidated)).toEqual([false]);

      await replayMigration(SOURCE_DRAFT_FK_VALIDATE_MIGRATION);
      expect((await fkState()).map((r) => r.convalidated)).toEqual([true]);
    } finally {
      await restoreFk();
    }
  }, T);
});

describe('outcomes recorded through the service (breeze_app, org context)', () => {
  async function seedService() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `tdo-s-${uniqueSuffix()}@example.test` });
    // Not registered for afterAll cleanup: the service writes audit_logs rows
    // for the org, and audit_logs is append-only (it also FKs the org), so
    // these fixtures are left in place — same as aiTimeEntryProposal.
    const ticketId = await insertTicket(org.id, partner.id);
    const ctx: DbAccessContext = {
      scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [],
      userId: user.id, currentPartnerId: partner.id,
    };
    const actor: TicketActor = { kind: 'user', userId: user.id, name: 'Service Tech' };
    const seedDraft = async (kind: 'reply' | 'resolution_note', content: string) => {
      const [d] = await admin().insert(ticketDrafts).values({
        ticketId, orgId: org.id, kind, content, replyClass: kind === 'reply' ? 'info_request' : null,
      }).returning();
      return d.id as string;
    };
    const readDraft = async (id: string) =>
      (await q<Record<string, any>>(sql`SELECT * FROM ticket_drafts WHERE id = ${id}::uuid`))[0]!;
    return { partner, org, user, ticketId, ctx, actor, seedDraft, readDraft };
  }

  it('send unedited: CRLF/trailing-space round trip is sent_unedited with outcome_at = consumed_at', async () => {
    const s = await seedService();
    const draftId = await s.seedDraft('reply', 'Hi,\nwhich printer?');
    const { comment } = await withDbAccessContext(s.ctx, () =>
      sendTicketDraft(s.ticketId, draftId, 'Hi,\r\nwhich printer? ', s.actor));
    const row = await s.readDraft(draftId);
    expect(row.state).toBe('consumed');
    expect(row.outcome).toBe('sent_unedited');
    expect(row.outcome_by).toBe(s.user.id);
    expect(row.outcome_at).not.toBeNull();
    expect(new Date(row.outcome_at).getTime()).toBe(new Date(row.consumed_at).getTime());
    expect(row.edit_similarity).toBeNull();
    const c = await q<{ source_draft_id: string | null }>(sql`SELECT source_draft_id FROM ticket_comments WHERE id = ${comment.id}::uuid`);
    expect(c[0]!.source_draft_id).toBe(draftId);
  }, T);

  it('send edited: sent_edited with edit_similarity in [0, 1)', async () => {
    const s = await seedService();
    const draftId = await s.seedDraft('reply', 'Hi,\nwhich printer?');
    await withDbAccessContext(s.ctx, () => sendTicketDraft(s.ticketId, draftId, 'Something else entirely', s.actor));
    const row = await s.readDraft(draftId);
    expect(row.outcome).toBe('sent_edited');
    expect(row.edit_similarity).not.toBeNull();
    expect(row.edit_similarity).toBeGreaterThanOrEqual(0);
    expect(row.edit_similarity).toBeLessThan(1);
  }, T);

  it('discard: outcome discarded with the actor and a time', async () => {
    const s = await seedService();
    const draftId = await s.seedDraft('reply', 'Hi,\nwhich printer?');
    await withDbAccessContext(s.ctx, () => discardTicketDraft(s.ticketId, draftId, s.actor));
    const row = await s.readDraft(draftId);
    expect(row.state).toBe('discarded');
    expect(row.outcome).toBe('discarded');
    expect(row.outcome_by).toBe(s.user.id);
    expect(row.outcome_at).not.toBeNull();
  }, T);

  it('supersede via the manage_tickets draft action: old row superseded with no actor, new row class other', async () => {
    const s = await seedService();
    const adminDb = admin();
    const [agent] = await adminDb.insert(aiAgents).values({
      partnerId: s.partner.id, orgId: null, kind: 'helpdesk', name: 'Outcome Agent', enabled: true, mode: 'shadow',
      toolAllowlist: ['manage_tickets'],
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      limits: {}, triggers: {}, recipients: { userIds: [], roleIds: [] }, createdBy: s.user.id,
    }).returning();
    const [run] = await adminDb.insert(aiAgentRuns).values({
      agentId: agent.id, orgId: s.org.id, deviceId: null, ticketId: s.ticketId, triggerKind: 'ticket',
      dedupeKey: `tdo-${uniqueSuffix()}`, modeAtStart: 'shadow', profile: 'triage',
      policySnapshot: { effective: { enabled: true, mode: 'shadow', toolAllowlist: ['manage_tickets'], protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, limits: {}, triggers: {} } } as never,
    }).returning();
    const auth = buildAgentAuthContext(
      { id: agent.id, orgId: null, partnerId: s.partner.id, name: 'Outcome Agent', kind: 'helpdesk' },
      { id: run.id, orgId: s.org.id, deviceId: null },
      { id: s.org.id, partnerId: s.partner.id },
    );
    const tools = new Map<string, AiTool>();
    registerTicketingTools(tools);
    const handler = tools.get('manage_tickets')!.handler;

    const first = JSON.parse(await withDbAccessContext(s.ctx, () =>
      handler({ action: 'draft', ticketId: s.ticketId, kind: 'reply', content: 'first draft' }, auth)));
    expect(first.error).toBeUndefined();
    const second = JSON.parse(await withDbAccessContext(s.ctx, () =>
      handler({ action: 'draft', ticketId: s.ticketId, kind: 'reply', content: 'second draft' }, auth)));
    expect(second.error).toBeUndefined();

    const rows = await q<Record<string, any>>(sql`
      SELECT * FROM ticket_drafts WHERE ticket_id = ${s.ticketId}::uuid ORDER BY created_at`);
    expect(rows).toHaveLength(2);
    const [oldRow, newRow] = rows as [Record<string, any>, Record<string, any>];
    expect(oldRow.state).toBe('superseded');
    expect(oldRow.outcome).toBe('superseded');
    expect(oldRow.outcome_at).not.toBeNull();
    expect(oldRow.outcome_by).toBeNull();
    expect(oldRow.superseded_by).toBe(newRow.id);
    expect(newRow.reply_class).toBe('other');
  }, T);

  it('resolve with an AI resolution note: draft sent_unedited, reply_class NULL', async () => {
    const s = await seedService();
    const draftId = await s.seedDraft('resolution_note', 'Replaced the driver.');
    await withDbAccessContext(s.ctx, () =>
      changeTicketStatus(s.ticketId, { status: 'resolved' }, { aiDraftId: draftId }, s.actor));
    const row = await s.readDraft(draftId);
    expect(row.state).toBe('consumed');
    expect(row.outcome).toBe('sent_unedited');
    expect(row.reply_class).toBeNull();
  }, T);

  it('an AI-draft send still stamps first_response_at', async () => {
    const s = await seedService();
    // Read through the Drizzle column: tickets.first_response_at is a naive
    // `timestamp`, which only the column mapper reads back in the zone it wrote.
    const readFirstResponse = async () =>
      (await admin().select({ at: tickets.firstResponseAt }).from(tickets).where(eq(tickets.id, s.ticketId)))[0]!.at as Date | null;
    expect(await readFirstResponse()).toBeNull();
    const draftId = await s.seedDraft('reply', 'Hello');
    const { firstResponseStamped } = await withDbAccessContext(s.ctx, () => sendTicketDraft(s.ticketId, draftId, undefined, s.actor));
    expect(firstResponseStamped).toBe(true);
    const after = await readFirstResponse();
    expect(after).not.toBeNull();
    expect(Math.abs(Date.now() - after!.getTime())).toBeLessThan(10_000);
  }, T);

  it('#14083: a follow-up draft send (first response already stamped) moves updated_at', async () => {
    const s = await seedService();
    await q(sql`UPDATE tickets SET updated_at = now() - interval '1 hour', first_response_at = now() - interval '1 hour'
      WHERE id = ${s.ticketId}::uuid`);
    const updatedAt = async () =>
      (await q<{ at: string }>(sql`SELECT updated_at::text AS at FROM tickets WHERE id = ${s.ticketId}::uuid`))[0]!.at;
    const before = await updatedAt();
    const draftId = await s.seedDraft('reply', 'Following up');
    const { firstResponseStamped } = await withDbAccessContext(s.ctx, () => sendTicketDraft(s.ticketId, draftId, undefined, s.actor));
    expect(firstResponseStamped).toBe(false);
    expect(await updatedAt() > before).toBe(true);
  }, T);
});
