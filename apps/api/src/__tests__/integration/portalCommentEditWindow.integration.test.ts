/**
 * A portal customer may edit or delete their own reply only until support
 * answers it. The answer closes the window however many customer replies
 * came in between, and a support reply that lands while the edit is waiting
 * for the ticket row closes it too: the check is repeated under the ticket
 * lock, so of an edit and a reply the one that takes the ticket row first wins.
 *
 * Real Postgres, two connections, the request-path DB context
 * (`withDbAccessContext` on the production `breeze_app` pool).
 */
import './setup';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { portalUsers, ticketComments, tickets } from '../../db/schema';
import {
  addTicketComment, deleteTicketComment, editTicketComment, portalCommentMutable, TicketServiceError, type TicketActor,
} from '../../services/ticketService';
import { portalOrgDbAccessContext } from '../../routes/portal/portalDbContext';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const CASE_TIMEOUT = 30_000;

async function seed() {
  const partner = await createPartner({ name: 'EditWindow-Partner' });
  const staff = await createUser({ partnerId: partner.id });
  const org = await createOrganization({ partnerId: partner.id, name: 'EditWindow-Org' });
  const [portalUser] = await getTestDb().insert(portalUsers).values({
    orgId: org.id, email: `edit-window-${crypto.randomUUID().slice(0, 8)}@example.test`, name: 'Customer',
    authMethod: 'password', status: 'active', browserAccess: 'granted',
  }).returning({ id: portalUsers.id });
  const [ticket] = await getTestDb().insert(tickets).values({
    orgId: org.id, partnerId: partner.id, subject: 'edit window', source: 'portal', priority: 'normal',
    ticketNumber: `EW-${crypto.randomUUID().slice(0, 8)}`,
  }).returning({ id: tickets.id });
  const [comment] = await getTestDb().insert(ticketComments).values({
    ticketId: ticket!.id, portalUserId: portalUser!.id, authorName: 'Customer', authorType: 'portal',
    content: 'original', isPublic: true, createdAt: new Date(Date.now() - 60_000),
  }).returning({ id: ticketComments.id });
  const staffCtx: DbAccessContext = {
    scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [],
    currentPartnerId: partner.id, userId: staff.id,
  };
  return {
    org, ticketId: ticket!.id, commentId: comment!.id,
    portalCtx: portalOrgDbAccessContext(org.id),
    portalActor: { kind: 'portal_user', portalUserId: portalUser!.id, name: 'Customer' } as TicketActor,
    staffCtx,
    staffActor: { kind: 'user', userId: staff.id, name: 'Tech' } as TicketActor,
  };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

const portalEdit = (f: Fixture, content = 'edited') =>
  withDbAccessContext(f.portalCtx, () =>
    editTicketComment(f.commentId, { content }, f.portalActor, { canManageAny: true, expectedTicketId: f.ticketId }));
const portalDelete = (f: Fixture) =>
  withDbAccessContext(f.portalCtx, () =>
    deleteTicketComment(f.commentId, f.portalActor, { canManageAny: true, expectedTicketId: f.ticketId }));

async function commentRow(id: string) {
  const [row] = await getTestDb().select({ content: ticketComments.content, deletedAt: ticketComments.deletedAt })
    .from(ticketComments).where(eq(ticketComments.id, id));
  return row!;
}

/** Poll (from a third connection) until some backend waits on a lock `holderPid` holds. */
async function waitUntilBlockedBehind(holderPid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
    `)) as unknown as Array<{ n: number }>;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`nothing blocked behind backend ${holderPid} within 10s`);
}

/**
 * Interleaving 1: a support reply is being written (it holds the ticket row),
 * the portal write starts and waits for the row, then the reply commits.
 */
async function replyCommitsWhilePortalWriteWaits<T>(f: Fixture, portalWrite: () => Promise<T>) {
  let holderPid = 0;
  let locked!: () => void;
  const lockedP = new Promise<void>((r) => { locked = r; });
  let go!: () => void;
  const goP = new Promise<void>((r) => { go = r; });

  const reply = getTestDb().transaction(async (tx) => {
    const [pid] = (await tx.execute(sql`SELECT pg_backend_pid()::int AS pid`)) as unknown as Array<{ pid: number }>;
    holderPid = pid!.pid;
    await tx.execute(sql`SELECT id FROM tickets WHERE id = ${f.ticketId}::uuid FOR UPDATE`);
    locked();
    await goP;
    await tx.insert(ticketComments).values({
      ticketId: f.ticketId, userId: null, authorName: 'Tech', authorType: 'internal',
      content: 'support reply', isPublic: true,
    });
  });
  await lockedP;
  const write = portalWrite();
  write.catch(() => undefined);
  try {
    await waitUntilBlockedBehind(holderPid);
  } finally {
    go();
  }
  const [w, r] = await Promise.allSettled([write, reply]);
  return { write: w, reply: r };
}

function expectStaffRepliedRefusal(s: PromiseSettledResult<unknown>) {
  expect(s.status).toBe('rejected');
  const err = (s as PromiseRejectedResult).reason;
  expect(err).toBeInstanceOf(TicketServiceError);
  expect((err as TicketServiceError).status).toBe(409);
  expect((err as TicketServiceError).code).toBe('STAFF_REPLIED');
}

describe('portal reply edit window', () => {
  runDb('a support reply closes the window however many customer replies came first', async () => {
    const f = await seed();
    const base = Date.now() - 50_000;
    await getTestDb().insert(ticketComments).values(Array.from({ length: 60 }, (_, i) => ({
      ticketId: f.ticketId, portalUserId: f.portalActor.kind === 'portal_user' ? f.portalActor.portalUserId : null,
      authorName: 'Customer', authorType: 'portal', content: `follow-up ${i}`, isPublic: true,
      createdAt: new Date(base + i * 100),
    })));
    await getTestDb().insert(ticketComments).values({
      ticketId: f.ticketId, userId: null, authorName: 'Tech', authorType: 'internal',
      content: 'support reply', isPublic: true, createdAt: new Date(base + 10_000),
    });
    const portalUserId = f.portalActor.kind === 'portal_user' ? f.portalActor.portalUserId : '';
    const result = await withDbAccessContext(f.portalCtx, () => portalCommentMutable(f.commentId, portalUserId));
    expect(result).toEqual({ ok: false, reason: 'staff_replied' });
  }, CASE_TIMEOUT);

  runDb('customer replies alone keep the window open', async () => {
    const f = await seed();
    const portalUserId = f.portalActor.kind === 'portal_user' ? f.portalActor.portalUserId : '';
    await getTestDb().insert(ticketComments).values({
      ticketId: f.ticketId, portalUserId, authorName: 'Customer', authorType: 'portal',
      content: 'follow-up', isPublic: true,
    });
    const result = await withDbAccessContext(f.portalCtx, () => portalCommentMutable(f.commentId, portalUserId));
    expect(result).toEqual({ ok: true });
    await portalEdit(f);
    expect((await commentRow(f.commentId)).content).toBe('edited');
  }, CASE_TIMEOUT);

  runDb('a support reply committed while a portal edit waits for the ticket blocks the edit', async () => {
    const f = await seed();
    const { write, reply } = await replyCommitsWhilePortalWriteWaits(f, () => portalEdit(f));
    expect(reply.status).toBe('fulfilled');
    expectStaffRepliedRefusal(write);
    expect((await commentRow(f.commentId)).content).toBe('original');
  }, CASE_TIMEOUT);

  runDb('a support reply committed while a portal delete waits for the ticket blocks the delete', async () => {
    const f = await seed();
    const { write, reply } = await replyCommitsWhilePortalWriteWaits(f, () => portalDelete(f));
    expect(reply.status).toBe('fulfilled');
    expectStaffRepliedRefusal(write);
    expect((await commentRow(f.commentId)).deletedAt).toBeNull();
  }, CASE_TIMEOUT);

  runDb('a portal edit that takes the ticket first completes, and the support reply lands after it', async () => {
    // Interleaving 2: the edit holds the ticket row (its request transaction is
    // still open) when the support reply is written; the reply waits, then lands.
    const f = await seed();
    let editPid = 0;
    let edited!: () => void;
    const editedP = new Promise<void>((r) => { edited = r; });
    let finish!: () => void;
    const finishP = new Promise<void>((r) => { finish = r; });

    const edit = withDbAccessContext(f.portalCtx, async () => {
      const [pid] = (await db.execute(sql`SELECT pg_backend_pid()::int AS pid`)) as unknown as Array<{ pid: number }>;
      editPid = pid!.pid;
      await editTicketComment(f.commentId, { content: 'edited first' }, f.portalActor, { canManageAny: true, expectedTicketId: f.ticketId });
      edited();
      await finishP;
    });
    edit.catch(() => undefined);
    await editedP;
    const reply = withDbAccessContext(f.staffCtx, () =>
      addTicketComment(f.ticketId, { content: 'support reply', isPublic: true }, f.staffActor));
    reply.catch(() => undefined);
    try {
      await waitUntilBlockedBehind(editPid);
    } finally {
      finish();
    }
    const [e, r] = await Promise.allSettled([edit, reply]);
    expect(e.status).toBe('fulfilled');
    expect(r.status).toBe('fulfilled');
    expect((await commentRow(f.commentId)).content).toBe('edited first');
    // The window is now closed for the next edit.
    await expect(portalEdit(f, 'edited again')).rejects.toMatchObject({ status: 409, code: 'STAFF_REPLIED' });
  }, CASE_TIMEOUT);

  runDb('another portal user of the same organization cannot edit or delete the reply', async () => {
    // The portal routes prove authorship first, then call the service with
    // canManageAny (the staff author rule cannot apply to a portal row). The
    // service proves it again on the locked comment row, so a caller that
    // reached it as the route does, with a different portal user, is refused
    // as if the reply did not exist, and the reply is left as it was.
    const f = await seed();
    const [other] = await getTestDb().insert(portalUsers).values({
      orgId: f.org.id, email: `edit-window-other-${crypto.randomUUID().slice(0, 8)}@example.test`, name: 'Colleague',
      authMethod: 'password', status: 'active', browserAccess: 'granted',
    }).returning({ id: portalUsers.id });
    const otherActor: TicketActor = { kind: 'portal_user', portalUserId: other!.id, name: 'Colleague' };

    const routeCheck = await withDbAccessContext(f.portalCtx, () => portalCommentMutable(f.commentId, other!.id));
    expect(routeCheck).toEqual({ ok: false, reason: 'not_author' });

    await expect(withDbAccessContext(f.portalCtx, () =>
      editTicketComment(f.commentId, { content: 'edited by a colleague' }, otherActor, { canManageAny: true, expectedTicketId: f.ticketId }),
    )).rejects.toMatchObject({ status: 404, message: 'Comment not found' });
    await expect(withDbAccessContext(f.portalCtx, () =>
      deleteTicketComment(f.commentId, otherActor, { canManageAny: true, expectedTicketId: f.ticketId }),
    )).rejects.toMatchObject({ status: 404, message: 'Comment not found' });
    expect(await commentRow(f.commentId)).toEqual({ content: 'original', deletedAt: null });

    // The author still can.
    await portalEdit(f, 'edited by the author');
    expect((await commentRow(f.commentId)).content).toBe('edited by the author');
  }, CASE_TIMEOUT);

  runDb('staff edits of their own comments are not affected by the customer window', async () => {
    const f = await seed();
    const added = await withDbAccessContext(f.staffCtx, () =>
      addTicketComment(f.ticketId, { content: 'support reply', isPublic: true }, f.staffActor));
    const updated = await withDbAccessContext(f.staffCtx, () =>
      editTicketComment(added.comment!.id, { content: 'support reply, corrected' }, f.staffActor, { canManageAny: false }));
    expect(updated.content).toBe('support reply, corrected');
  }, CASE_TIMEOUT);
});
